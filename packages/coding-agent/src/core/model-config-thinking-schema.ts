import { Type } from "typebox";

/** models.json thinking-level vocabulary: `thinkingLevelMap` and `defaultThinkingLevel` (senpi#2196). */
const ThinkingLevelMapValueSchema = Type.Union([Type.String(), Type.Null()]);

export const ThinkingLevelMapSchema = Type.Object({
	off: Type.Optional(ThinkingLevelMapValueSchema),
	minimal: Type.Optional(ThinkingLevelMapValueSchema),
	low: Type.Optional(ThinkingLevelMapValueSchema),
	medium: Type.Optional(ThinkingLevelMapValueSchema),
	high: Type.Optional(ThinkingLevelMapValueSchema),
	xhigh: Type.Optional(ThinkingLevelMapValueSchema),
	max: Type.Optional(ThinkingLevelMapValueSchema),
	persistent: Type.Optional(ThinkingLevelMapValueSchema),
});

export const ThinkingLevelSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
	Type.Literal("persistent"),
]);
