import { describe, expect, test } from "vitest"
import { AGENT_MODES, applyAgentMode, cycleAgentMode, DEFAULT_AGENT_MODE, findAgentMode } from "./agent-modes.ts"

describe("agent modes", () => {
	describe("#given the mode list", () => {
		test("#then the four modes are present in cycle order with Hephaestus first", () => {
			// given
			const ids = AGENT_MODES.map((mode) => mode.id)

			// then
			expect(ids).toEqual(["hephaestus", "sisyphus", "prometheus", "atlas"])
			expect(DEFAULT_AGENT_MODE).toBe("hephaestus")
		})
	})

	describe("#given a mode", () => {
		test("#when cycling forward #then it walks the list and wraps", () => {
			// given
			const start = DEFAULT_AGENT_MODE

			// when
			const steps = [
				cycleAgentMode(start, 1),
				cycleAgentMode("sisyphus", 1),
				cycleAgentMode("prometheus", 1),
				cycleAgentMode("atlas", 1),
			]

			// then
			expect(steps).toEqual(["sisyphus", "prometheus", "atlas", "hephaestus"])
		})

		test("#when cycling backward #then it wraps the other way", () => {
			// when
			const back = cycleAgentMode("hephaestus", -1)

			// then
			expect(back).toBe("atlas")
		})
	})

	describe("#given a submission", () => {
		test("#when the mode has no command #then the text is untouched", () => {
			expect(applyAgentMode("hello", "hephaestus")).toBe("hello")
		})

		test("#when the mode attaches a command #then it is prepended once", () => {
			expect(applyAgentMode("hello", "sisyphus")).toBe("ulw hello")
			expect(applyAgentMode("hello", "prometheus")).toBe("/ulw-plan hello")
			expect(applyAgentMode("hello", "atlas")).toBe("/ulw-execute hello")
		})

		test("#when the user already typed the command #then it is not repeated", () => {
			// given
			const typed = "/ulw-plan design the migration"

			// when
			const submitted = applyAgentMode(typed, "prometheus")

			// then
			expect(submitted).toBe(typed)
			expect(submitted.split("/ulw-plan").length - 1).toBe(1)
		})

		test("#when the mode command is a bare word #then a leading match still counts", () => {
			// given
			const typed = "  ulw build the thing"

			// then
			expect(applyAgentMode(typed, "sisyphus")).toBe(typed)
		})
	})

	describe("#given an unknown id", () => {
		test("#then it falls back to Hephaestus instead of throwing", () => {
			expect(findAgentMode("nope" as never).id).toBe("hephaestus")
			expect(cycleAgentMode("nope" as never, 1)).toBe("sisyphus")
		})
	})
})
