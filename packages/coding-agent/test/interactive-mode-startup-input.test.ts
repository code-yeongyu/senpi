import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

vi.mock("../src/utils/version-check.ts", () => ({
	checkForNewPiVersion: vi.fn(async () => undefined),
	getReleaseChangelogUrl: vi.fn((version: string) => `https://example.invalid/releases/${version}`),
}));

type EchoControllerStub = ReturnType<typeof createEchoControllerStub>;

function createEchoControllerStub() {
	return {
		begin: vi.fn(() => "pending-test"),
		promptOptions: vi.fn(() => ({ preflightResult: vi.fn(), promptDisposition: vi.fn() })),
		reject: vi.fn(),
	};
}

type SubmitContext = {
	composerDestination: { kind: "chat" };
	submitAsyncQuestionComment: (text: string) => boolean;
	defaultEditor: { onSubmit?: (text: string) => void | Promise<void> };
	editor: {
		addToHistory?: (text: string) => void;
		setText: (text: string) => void;
	};
	session: {
		isCompacting: boolean;
		isStreaming: boolean;
		isBashRunning: boolean;
		messages: unknown[];
		prompt: (text: string, options?: unknown) => Promise<void>;
	};
	flushPendingBashComponents: () => void;
	hideShortcutOverlay: () => void;
	isExtensionCommand: (text: string) => boolean;
	lastEditorText: string;
	onInputCallback?: (input: { text: string; images?: unknown[]; pendingEchoId: string | undefined }) => void;
	pendingUserInputs: { text: string; images?: unknown[]; pendingEchoId: string | undefined }[];
	pendingImages: Map<number, unknown>;
	optimisticUserEchoes: EchoControllerStub;
	takeSubmissionImages: (submittedText: string) => unknown[];
	beginUserEcho: (text: string, images?: readonly unknown[]) => string | undefined;
	updatePendingMessagesDisplay: () => void;
	ui: { requestRender: () => void };
};

type InputContext = {
	onInputCallback?: (input: { text: string; images?: unknown[]; pendingEchoId?: string }) => void;
	pendingUserInputs: { text: string; images?: unknown[]; pendingEchoId?: string }[];
	beginUserEcho: (text: string, images?: readonly unknown[]) => string | undefined;
	updatePendingMessagesDisplay: () => void;
};

type StartupSubmitContext = {
	editor: { setText: (text: string) => void };
	showStatus: (message: string) => void;
	shutdown?: () => Promise<void>;
};

type ExtensionShutdownContext = {
	shutdownRequested: boolean;
	session: { isIdle: boolean };
	shutdown: () => Promise<void>;
};

type RunContext = {
	optimisticUserEchoes: EchoControllerStub;
	init: () => Promise<void>;
	version: string;
	options: Record<string, never>;
	session: {
		modelRuntime: {
			getError: () => string | undefined;
			getWarnings: () => readonly string[];
			refresh: () => Promise<void>;
		};
		fallbackValidationWarnings: readonly string[];
		prompt: (text: string, options?: unknown) => Promise<void>;
	};
	checkForPackageUpdates: () => Promise<string[]>;
	checkTmuxSetup: () => Promise<string | undefined>;
	maybeWarnAboutAnthropicSubscriptionAuth: () => Promise<void>;
	getUserInput: () => Promise<{ text: string; images?: unknown[]; pendingEchoId: string }>;
	buildMainLoopPromptOptions: (userInput: { text: string; images?: unknown[]; pendingEchoId: string }) => {
		streamingBehavior: "steer";
		preflightResult: (s: boolean) => void;
		promptDisposition: (d: string) => void;
	};
	runInputSentDuringSettle: () => Promise<void>;
	clearStatusIndicator: (kind?: string) => void;
	ui: { requestRender: () => void };
	agentIdle: boolean;
	showNewVersionNotification: (version: string) => void;
	showPackageUpdateNotification: (packages: string[]) => void;
	showRiskyMainModelWarning: () => void;
	showWarning: (message: string) => void;
	showNoticeBox: (spec: unknown) => void;
	showError: (message: string) => void;
	sessionManager: { getCwd: () => string };
	settingsManager?: StartupSettingsStub;
};

type StartupSettingsStub = { quiet: boolean; getQuietStartup(): boolean };

type InteractiveModePrivate = {
	handleStartupSubmit(this: StartupSubmitContext, text: string): void;
	requestExtensionShutdown(this: ExtensionShutdownContext): void;
	checkShutdownRequested(this: ExtensionShutdownContext): Promise<void>;
	setupEditorSubmitHandler(this: SubmitContext): void;
	submitAsyncQuestionComment(this: SubmitContext, text: string): boolean;
	getUserInput(this: InputContext): Promise<{ text: string; images?: unknown[] }>;
	takeSubmissionImages(this: SubmitContext, submittedText: string): unknown[];
	beginUserEcho(this: SubmitContext, text: string, images?: readonly unknown[]): string | undefined;
	buildMainLoopPromptOptions(
		this: RunContext,
		userInput: { text: string; images?: unknown[]; pendingEchoId: string },
	): { streamingBehavior: "steer"; preflightResult: (s: boolean) => void; promptDisposition: (d: string) => void };
	run(this: RunContext): Promise<void>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown as InteractiveModePrivate;

function createRunContext(options: {
	getUserInput: RunContext["getUserInput"];
	warnings?: readonly string[];
}): RunContext {
	const context: RunContext = {
		optimisticUserEchoes: createEchoControllerStub(),
		init: vi.fn(async () => {}),
		version: "test",
		options: {},
		session: {
			modelRuntime: {
				getError: vi.fn(() => undefined),
				getWarnings: vi.fn(() => options.warnings ?? []),
				refresh: vi.fn(async () => undefined),
			},
			fallbackValidationWarnings: [],
			prompt: vi.fn(async (_text: string, _options?: unknown) => {}),
		},
		checkForPackageUpdates: vi.fn(async (): Promise<string[]> => []),
		checkTmuxSetup: vi.fn(async () => undefined),
		maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(async () => {}),
		getUserInput: options.getUserInput,
		buildMainLoopPromptOptions: (userInput: { text: string; images?: unknown[]; pendingEchoId: string }) =>
			interactiveModePrototype.buildMainLoopPromptOptions.call(context, userInput),
		runInputSentDuringSettle: vi.fn(async () => {}),
		clearStatusIndicator: vi.fn(),
		ui: { requestRender: vi.fn() },
		agentIdle: false,
		showNewVersionNotification: vi.fn(),
		showPackageUpdateNotification: vi.fn(),
		showRiskyMainModelWarning: vi.fn(),
		showWarning: vi.fn(),
		showNoticeBox: vi.fn(),
		sessionManager: { getCwd: () => process.cwd() },
		showError: vi.fn(),
	};
	return context;
}

// Built in its own frame so the test body holds no strong reference to the stub.
function installStartupSettings(context: RunContext, quiet: boolean): WeakRef<object> {
	const settings: StartupSettingsStub = {
		quiet,
		// Reads its receiver: an unbound call would throw instead of answering.
		getQuietStartup() {
			return this.quiet;
		},
	};
	context.settingsManager = settings;
	return new WeakRef(settings);
}

function createSubmitContext(): SubmitContext {
	const context: SubmitContext = {
		// Refs #1645: preserve the production classifier in this borrowed receiver.
		composerDestination: { kind: "chat" },
		submitAsyncQuestionComment: (text) => interactiveModePrototype.submitAsyncQuestionComment.call(context, text),
		defaultEditor: {},
		editor: {
			addToHistory: vi.fn(),
			setText: vi.fn(),
		},
		session: {
			isCompacting: false,
			isStreaming: false,
			isBashRunning: false,
			messages: [],
			prompt: vi.fn(async () => {}),
		},
		flushPendingBashComponents: vi.fn(),
		hideShortcutOverlay: vi.fn(),
		isExtensionCommand: vi.fn(() => false),
		lastEditorText: "",
		pendingUserInputs: [],
		pendingImages: new Map(),
		optimisticUserEchoes: createEchoControllerStub(),
		takeSubmissionImages: vi.fn(() => []),
		beginUserEcho: vi.fn(() => undefined),
		updatePendingMessagesDisplay: vi.fn(),
		ui: { requestRender: vi.fn() },
	};
	// Borrowed receiver: resolve markers with the REAL production helper (its
	// only dependencies are the pendingImages map above).
	context.takeSubmissionImages = interactiveModePrototype.takeSubmissionImages.bind(context);
	context.beginUserEcho = interactiveModePrototype.beginUserEcho.bind(context);
	return context;
}

describe("InteractiveMode startup input", () => {
	it("restores a prompt submitted while managed-tool setup is running", () => {
		const context: StartupSubmitContext = {
			editor: { setText: vi.fn() },
			showStatus: vi.fn(),
		};

		interactiveModePrototype.handleStartupSubmit.call(context, "early prompt");

		expect(context.editor.setText).toHaveBeenCalledWith("early prompt");
		expect(context.showStatus).toHaveBeenCalledWith("Startup is still in progress");
	});

	it.each(["/quit", "/exit"])(
		"shuts down when %s is submitted while managed-tool setup is running",
		(command: string) => {
			const context: StartupSubmitContext = {
				editor: { setText: vi.fn() },
				showStatus: vi.fn(),
				shutdown: vi.fn(async () => {}),
			};

			interactiveModePrototype.handleStartupSubmit.call(context, command);

			// The quit command is a control action, not a prompt: it must not be parked in
			// the editor, because a non-empty editor also disables the Ctrl+D quit escape.
			expect(context.shutdown).toHaveBeenCalledTimes(1);
			expect(context.editor.setText).not.toHaveBeenCalledWith(command);
			expect(context.showStatus).not.toHaveBeenCalledWith("Startup is still in progress");
		},
	);

	it("honors an extension shutdown request immediately while the session is idle", () => {
		const context: ExtensionShutdownContext = {
			shutdownRequested: false,
			session: { isIdle: true },
			shutdown: vi.fn(async () => {}),
		};

		interactiveModePrototype.requestExtensionShutdown.call(context);

		// An idle session emits no further agent_settled event, so a deferred request
		// would strand until the user happened to run another turn.
		expect(context.shutdownRequested).toBe(true);
		expect(context.shutdown).toHaveBeenCalledTimes(1);
	});

	it("defers an extension shutdown request raised mid-turn", () => {
		const context: ExtensionShutdownContext = {
			shutdownRequested: false,
			session: { isIdle: false },
			shutdown: vi.fn(async () => {}),
		};

		interactiveModePrototype.requestExtensionShutdown.call(context);

		expect(context.shutdownRequested).toBe(true);
		expect(context.shutdown).not.toHaveBeenCalled();
	});

	it("consumes a pending shutdown request when the agent reaches idle", async () => {
		const context: ExtensionShutdownContext = {
			shutdownRequested: true,
			session: { isIdle: true },
			shutdown: vi.fn(async () => {}),
		};

		await interactiveModePrototype.checkShutdownRequested.call(context);

		expect(context.shutdown).toHaveBeenCalledTimes(1);
	});

	it("queues a normal prompt submitted before the input callback is installed", async () => {
		const context = createSubmitContext();
		interactiveModePrototype.setupEditorSubmitHandler.call(context);

		await context.defaultEditor.onSubmit?.(" early prompt ");

		expect(context.pendingUserInputs).toEqual([{ text: "early prompt", pendingEchoId: undefined }]);
		expect(context.optimisticUserEchoes.begin).not.toHaveBeenCalled();
		expect(context.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		expect(context.flushPendingBashComponents).toHaveBeenCalledTimes(1);
		expect(context.editor.addToHistory).toHaveBeenCalledWith("early prompt");
	});

	it("returns queued startup input before installing a new input callback", async () => {
		const context: InputContext = {
			pendingUserInputs: [{ text: "queued prompt" }],
			beginUserEcho: vi.fn(() => "pending-test"),
			updatePendingMessagesDisplay: vi.fn(),
		};

		await expect(interactiveModePrototype.getUserInput.call(context)).resolves.toEqual({
			text: "queued prompt",
			pendingEchoId: "pending-test",
		});
		expect(context.beginUserEcho).toHaveBeenCalledWith("queued prompt", undefined);
		expect(context.updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		expect(context.onInputCallback).toBeUndefined();
		expect(context.pendingUserInputs).toEqual([]);
	});

	it("preserves steer intent when the main loop drains queued input", async () => {
		// Given a queued prompt followed by a sentinel that stops the infinite loop.
		const stopMainLoop = new Error("stop interactive loop");
		const getUserInput = vi
			.fn<() => Promise<{ text: string; images?: unknown[]; pendingEchoId: string }>>()
			.mockResolvedValueOnce({ text: "queued prompt", pendingEchoId: "pending-test" })
			.mockRejectedValueOnce(stopMainLoop);
		const context = createRunContext({ getUserInput });
		const prompt = context.session.prompt;

		// When the real run loop drains that prompt.
		await expect(interactiveModePrototype.run.call(context)).rejects.toBe(stopMainLoop);

		// Then dispatch retains steer intent in case a continuation became active.
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt).toHaveBeenCalledWith(
			"queued prompt",
			expect.objectContaining({
				streamingBehavior: "steer",
				preflightResult: expect.any(Function),
				promptDisposition: expect.any(Function),
			}),
		);
	});

	// The settings stub reads its receiver, so a lost binding throws instead of answering.
	// A hand-built context has no settings manager and must show full detail.
	it.each([
		{ name: "folds repeated model warnings in quiet startup", quiet: true, noticeBoxes: 1, warnings: 0 },
		{ name: "shows every model warning in full startup", quiet: false, noticeBoxes: 0, warnings: 2 },
		{ name: "shows every model warning without a settings manager", quiet: undefined, noticeBoxes: 0, warnings: 2 },
	])("$name", async ({ quiet, noticeBoxes, warnings }) => {
		const stopMainLoop = new Error("stop interactive loop");
		const context = createRunContext({
			getUserInput: vi.fn(() => Promise.reject(stopMainLoop)),
			warnings: ["first warning", "second warning"],
		});
		if (quiet !== undefined) installStartupSettings(context, quiet);

		await expect(interactiveModePrototype.run.call(context)).rejects.toBe(stopMainLoop);

		expect(context.showNoticeBox).toHaveBeenCalledTimes(noticeBoxes);
		expect(context.showWarning).toHaveBeenCalledTimes(warnings);
	});

	it("does not retain the startup settings manager while the main loop waits for input", async () => {
		// A /new swaps the live settings manager. The suspended run() frame outlives that swap, so it
		// must not hold anything bound to the startup one: that pins its listeners and the old session.
		const stopMainLoop = new Error("stop interactive loop");
		const input = Promise.withResolvers<never>();
		const reachedInput = Promise.withResolvers<void>();
		const context = createRunContext({
			getUserInput: vi.fn(() => {
				reachedInput.resolve();
				return input.promise;
			}),
		});
		const startupSettings = installStartupSettings(context, true);
		const running = interactiveModePrototype.run.call(context);
		try {
			await reachedInput.promise;

			context.settingsManager = undefined;
			// WeakRef targets stay alive through the job that created the reference.
			await new Promise<void>((resolve) => setImmediate(resolve));
			setFlagsFromString("--expose-gc");
			runInNewContext("gc")();

			expect(startupSettings.deref()).toBeUndefined();
		} finally {
			// Release the parked loop even when the assertion fails, so the run never outlives the test.
			input.reject(stopMainLoop);
			await expect(running).rejects.toBe(stopMainLoop);
		}
	});
});
