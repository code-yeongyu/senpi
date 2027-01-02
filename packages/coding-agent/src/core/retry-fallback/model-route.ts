import { z } from "zod";

const modelRung = z.object({
	provider: z.string().min(1).max(256),
	id: z.string().min(1).max(512),
	thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
});

export const modelRouteSchema = z.object({
	profileId: z.string().min(1).max(200).optional(),
	models: z.tuple([modelRung]).rest(modelRung),
	inherited: z.literal(true).optional(),
	explicit: z.literal(true).optional(),
	revertPolicy: z.enum(["turn", "cooldown-expiry", "never"]).optional(),
});

export type SessionModelRoute = z.infer<typeof modelRouteSchema>;
export type SessionModelRung = z.infer<typeof modelRung>;
