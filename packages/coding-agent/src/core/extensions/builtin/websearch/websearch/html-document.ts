import { parseHTML } from "linkedom";
import { checkPageDepth } from "../../../../html-page-depth.ts";

export function parseHtmlDocument(html: string): Document {
	checkPageDepth(html);
	return parseHTML(html).document;
}
