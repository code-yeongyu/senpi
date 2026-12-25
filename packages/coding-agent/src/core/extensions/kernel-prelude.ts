import type { KernelPreludeContribution } from "./types.ts";

/** Helpers every eval kernel (JavaScript and Python) installs before any contribution runs. */
const KERNEL_BUILTIN_GLOBALS: ReadonlySet<string> = new Set([
	"agent",
	"completion",
	"display",
	"env",
	"log",
	"output",
	"parallel",
	"phase",
	"pipeline",
	"print",
	"read",
	"tool",
	"tool_schema",
	"tools",
	"workpool",
	"write",
]);

/** JS kernel globals installed on opt-in (`jsCells.scope`); a binding or prelude must not shadow them. */
const JS_OPT_IN_KERNEL_GLOBALS: ReadonlySet<string> = new Set(["scope"]);

/**
 * Public Python 3 builtins (3.10 through 3.15). Python contributions execute in `USER_NS`, so defining one of
 * these names silently shadows the builtin in every Python cell.
 */
const PYTHON_BUILTIN_NAMES: ReadonlySet<string> = new Set([
	"ArithmeticError",
	"AssertionError",
	"AttributeError",
	"BaseException",
	"BaseExceptionGroup",
	"BlockingIOError",
	"BrokenPipeError",
	"BufferError",
	"BytesWarning",
	"ChildProcessError",
	"ConnectionAbortedError",
	"ConnectionError",
	"ConnectionRefusedError",
	"ConnectionResetError",
	"DeprecationWarning",
	"EOFError",
	"Ellipsis",
	"EncodingWarning",
	"EnvironmentError",
	"Exception",
	"ExceptionGroup",
	"False",
	"FileExistsError",
	"FileNotFoundError",
	"FloatingPointError",
	"FutureWarning",
	"GeneratorExit",
	"IOError",
	"ImportCycleError",
	"ImportError",
	"ImportWarning",
	"IndentationError",
	"IndexError",
	"InterruptedError",
	"IsADirectoryError",
	"KeyError",
	"KeyboardInterrupt",
	"LookupError",
	"MemoryError",
	"ModuleNotFoundError",
	"NameError",
	"None",
	"NotADirectoryError",
	"NotImplemented",
	"NotImplementedError",
	"OSError",
	"OverflowError",
	"PendingDeprecationWarning",
	"PermissionError",
	"ProcessLookupError",
	"PythonFinalizationError",
	"RecursionError",
	"ReferenceError",
	"ResourceWarning",
	"RuntimeError",
	"RuntimeWarning",
	"StopAsyncIteration",
	"StopIteration",
	"SyntaxError",
	"SyntaxWarning",
	"SystemError",
	"SystemExit",
	"TabError",
	"TimeoutError",
	"True",
	"TypeError",
	"UnboundLocalError",
	"UnicodeDecodeError",
	"UnicodeEncodeError",
	"UnicodeError",
	"UnicodeTranslateError",
	"UnicodeWarning",
	"UserWarning",
	"ValueError",
	"Warning",
	"ZeroDivisionError",
	"abs",
	"aiter",
	"all",
	"anext",
	"any",
	"ascii",
	"bin",
	"bool",
	"breakpoint",
	"bytearray",
	"bytes",
	"callable",
	"chr",
	"classmethod",
	"compile",
	"complex",
	"copyright",
	"credits",
	"delattr",
	"dict",
	"dir",
	"divmod",
	"enumerate",
	"eval",
	"exec",
	"exit",
	"filter",
	"float",
	"format",
	"frozendict",
	"frozenset",
	"getattr",
	"globals",
	"hasattr",
	"hash",
	"help",
	"hex",
	"id",
	"input",
	"int",
	"isinstance",
	"issubclass",
	"iter",
	"len",
	"license",
	"list",
	"locals",
	"map",
	"max",
	"memoryview",
	"min",
	"next",
	"object",
	"oct",
	"open",
	"ord",
	"pow",
	"print",
	"property",
	"quit",
	"range",
	"repr",
	"reversed",
	"round",
	"sentinel",
	"set",
	"setattr",
	"slice",
	"sorted",
	"staticmethod",
	"str",
	"sum",
	"super",
	"tuple",
	"type",
	"vars",
	"zip",
]);

export function isKernelGlobalReserved(name: string): boolean {
	return (
		KERNEL_BUILTIN_GLOBALS.has(name) ||
		JS_OPT_IN_KERNEL_GLOBALS.has(name) ||
		PYTHON_BUILTIN_NAMES.has(name) ||
		name.startsWith("__")
	);
}

export class KernelPreludeCollisionError extends Error {
	readonly name = "KernelPreludeCollisionError";
	readonly toolName: string;
	readonly collidingExport: string;

	constructor(toolName: string, collidingExport: string) {
		super(
			`Tool "${toolName}" kernelPrelude export "${collidingExport}" collides with a built-in eval kernel global.`,
		);
		this.toolName = toolName;
		this.collidingExport = collidingExport;
	}
}

/**
 * The `kernelPrelude` a tool projects through `getAllTools()`. Throws when an export would shadow a built-in kernel
 * helper, the opt-in JS `scope` helper, a Python builtin, or a `__`-prefixed kernel internal, since installing it
 * would break every later cell.
 */
export function projectKernelPrelude(
	toolName: string,
	prelude: KernelPreludeContribution | undefined,
): KernelPreludeContribution | undefined {
	const collision = prelude?.exports.find(isKernelGlobalReserved);
	if (collision !== undefined) throw new KernelPreludeCollisionError(toolName, collision);
	return prelude;
}
