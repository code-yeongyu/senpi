import { sessionTurnPath } from "../session-turn-run.ts";

export const path = sessionTurnPath(
	"session-turn",
	[
		{ variant: "7 MB", bytes: 7_000_000 },
		{ variant: "25 MB", bytes: 25_000_000 },
	],
	"7 or 25 MB",
);
