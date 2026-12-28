import type { ExtensionAPI } from "../../types.ts";
import {
	CONTINUATION_HOLD_STATE_EVENT,
	isContinuationHoldStateEvent,
	isTerminalMonitorStateEvent,
	isWakeSourceStateEvent,
	pausedMonitorStalls,
	TERMINAL_MONITOR_STATE_EVENT,
	WAKE_SOURCE_STATE_EVENT,
	type WakeSourceStateEvent,
} from "../monitor-state-event.ts";

type GoalChannelEvents = NonNullable<ExtensionAPI["events"]>;

export const TERMINAL_MONITORS_WAKE_SOURCE = "terminal-monitors";

interface GoalChannelCallbacks {
	readonly onWakeSource: (source: string, activeCount: number, event?: WakeSourceStateEvent) => void;
	readonly onContinuationHold: (source: string, active: boolean) => void;
}

export function subscribeGoalChannelState(
	events: GoalChannelEvents,
	callbacks: GoalChannelCallbacks,
): Array<() => void> {
	return [
		events.on(TERMINAL_MONITOR_STATE_EVENT, (data) => {
			if (!isTerminalMonitorStateEvent(data)) return;
			const source = TERMINAL_MONITORS_WAKE_SOURCE;
			const { activeCount, monitors = [] } = data;
			callbacks.onWakeSource(source, activeCount, { source, activeCount, stalled: pausedMonitorStalls(monitors) });
		}),
		events.on(WAKE_SOURCE_STATE_EVENT, (data) => {
			if (isWakeSourceStateEvent(data)) callbacks.onWakeSource(data.source, data.activeCount, data);
		}),
		events.on(CONTINUATION_HOLD_STATE_EVENT, (data) => {
			if (isContinuationHoldStateEvent(data)) callbacks.onContinuationHold(data.source, data.active);
		}),
	];
}
