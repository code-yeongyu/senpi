import { Parser } from "htmlparser2";
import { parseHTML } from "linkedom";

/** Browsers nest no deeper; result pages stay under 40 levels. */
const MAX_PAGE_DEPTH = 512;

export function parseHtmlDocument(html: string): Document {
	checkPageDepth(html);
	return parseHTML(html).document;
}

function checkPageDepth(html: string): void {
	let depth = 0;
	const parser = new Parser({
		onopentagname() {
			depth += 1;
			if (depth > MAX_PAGE_DEPTH) throw new Error(`Results page is nested deeper than ${MAX_PAGE_DEPTH} levels`);
		},
		onclosetag() {
			depth -= 1;
		},
	});
	parser.end(html);
}
