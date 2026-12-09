// When the phone's menu button carries a dot (docs/design.md "Done while you were away").

/** Whether the drawer holds something to look at: a Needs you item or unseen finished work. */
export function hasNavDot(needsYou: number | undefined, doneAway: number | undefined): boolean {
	return (needsYou ?? 0) > 0 || (doneAway ?? 0) > 0;
}
