// The preview card of a pinned tile or a rail avatar (docs/design.md §3, docs/grok-parity-plan.md §5 P1b; Grok Bot S31,
// S32): the bot's name and the start of its latest answer, two lines, shown on hover and on keyboard focus. The sidebar
// draws it beside itself, outside its scrolling list, so the list never clips it; it is visual only (`aria-hidden`) — the
// tile and the rail avatar carry the same words for a screen reader.
export function SidebarPreview(props: { name: string; text: string }) {
	return (
		<div className="preview-card" aria-hidden="true">
			<span className="preview-name">{props.name}</span>
			<span className="preview-text">{props.text}</span>
		</div>
	);
}
