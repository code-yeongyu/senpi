// Run with npx tla@0.0.24 idle-picture-rows.tla.ts -noTE
// One group with one finished picture card and one call that may never get its result, resumed at most once.
// Excludes the cache's size, other cards and what a frame draws besides the picture's rows.
let active = true;
let hasResult = false;
let interrupted = false;
let ticks = 0;
let picture = 1;
let rowsOf = 0;
let needless = false;
let stale = false;

const pending = () => !hasResult && !interrupted;

export const processEndsAndSessionIsResumed = () => {
	if (!active) return;
	active = false;
	rowsOf = 0;
	if (!hasResult) interrupted = true;
};

export const resultArrives = () => {
	if (!active || hasResult) return;
	hasResult = true;
};

export const pictureChanges = () => {
	if (!active || picture >= 2) return;
	picture += 1;
};

export const frame = () => {
	if (!pending() || ticks >= 4) return;
	ticks += 1;
	if (rowsOf === picture) return;
	needless = rowsOf === picture;
	rowsOf = picture;
	stale = rowsOf !== picture;
};

export const idleSessionAsksForNoFrames = () => active || !pending();
export const unchangedPictureIsReadOnce = () => !needless;
export const shownPictureIsCurrent = () => !stale;
