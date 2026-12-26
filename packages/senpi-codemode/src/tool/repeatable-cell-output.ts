import type { RepeatableText } from "@code-yeongyu/senpi";

/**
 * Declares the output a cell message carries on the lines after `heading`. A finished cell's output reaches the model
 * through a peek or stop result and through its completion notice; senpi sends the text once per request.
 */
export function repeatableCellOutput(cellId: string, heading: string, output: string): readonly RepeatableText[] {
	return output.length === 0
		? []
		: [{ source: `eval cell ${cellId}`, start: heading.length + 1, length: output.length }];
}
