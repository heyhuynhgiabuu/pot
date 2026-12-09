// The words of Settings › AI accounts' Web search group (docs/settings-design.md "Web search"), pure, so the page's tests
// need no browser: every sentence is for someone who does not know what a model vendor or a search provider is
// (docs/design.md §10). With no search service set, the models that have their own web search use it
// (src/core/native-search.ts).
/** What the row shows while no search service is set: said without the vendor's name. */
export const BUILT_IN_LABEL = "Built in (models that can search the web do it on their own)";
/** The same choice in the picker. */
export const BUILT_IN_OPTION = "Built in";
/** What choosing it means; saving it drops any search key saved before. */
export const BUILT_IN_HINT =
	"Some models can search the web on their own and keep doing so; others can't search until you choose a search service here. Saving this choice removes any search key you saved before.";
