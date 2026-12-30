import { Parser } from "htmlparser2";

/** Browsers nest no deeper; ordinary pages stay under 40 levels. */
const MAX_PAGE_DEPTH = 512;

/** Throws for a page nested deeper than the limit; call before building a document from it. */
export function checkPageDepth(html: string): void {
	let depth = 0;
	const parser = new Parser({
		onopentagname() {
			depth += 1;
			if (depth > MAX_PAGE_DEPTH) throw new Error(`Page is nested deeper than ${MAX_PAGE_DEPTH} levels`);
		},
		onclosetag() {
			depth -= 1;
		},
	});
	parser.end(html);
}
