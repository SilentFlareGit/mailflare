/**
 * Fork (FORK.md, "No pricing buttons"): this installation is not offered for sale, so every link to the
 * licence and pricing page is hidden. Set to true to show them again. /licenses itself still works by URL.
 */
export const SHOW_PRICING = false;

/** Whether a navigation entry pointing at `href` should be shown. */
export function showPricingLink(href: string): boolean {
	return SHOW_PRICING || href !== "/licenses";
}
