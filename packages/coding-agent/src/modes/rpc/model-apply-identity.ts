/** Service-issued, non-secret identifiers only. Neither value is a credential or an ordered counter. */
export function validModelApplyId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) &&
		!/^(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ[^.]*\.)/i.test(value)
	);
}
