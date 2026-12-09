// The group badge of a group chat (docs/pot-ui-redesign.md §4): a rounded-square frame holding up to 3 overlapping
// member avatars (plus "+N" when larger) and a bottom-right corner member-count pill so even a 1-member group never
// resembles a 1:1 bot. Icon frame is `aria-hidden`; an `sr-only` span announces the member count before the room name.
import { tr } from "./i18n.ts";
import { Avatar } from "./icons.tsx";
import { type RoomMember, stackOf } from "./rooms.ts";

/** Rounded-square group badge frame with stacked member avatars and corner member count. */
export function StackedAvatar(props: {
	members: readonly RoomMember[];
	/** A member's role text (the avatar's glyph is chosen from it); absent = the initial or the name's glyph. */
	roleOf?: (slug: string) => string;
	size?: 20 | 32;
	/** The dot at the last avatar's corner, as a row's status dot. */
	status?: "working" | "failed";
}) {
	const { members, roleOf, status } = props;
	const { shown, more } = stackOf(members);
	const size = props.size ?? 20;
	const countLabel =
		members.length === 1 ? tr("1 member") : tr("{count} members", { count: members.length });
	return (
		<>
			<span className={`group-badge s${size}`} aria-hidden="true">
				<span className={`stack s${size}`}>
					{shown.map((member, at) => (
						<span className="stack-item" key={member.slug}>
							<Avatar
								slug={member.slug}
								name={member.name}
								role={roleOf?.(member.slug)}
								size={size}
								status={at === shown.length - 1 && more === 0 ? status : undefined}
							/>
						</span>
					))}
					{more > 0 ? <span className={`stack-item stack-more s${size}`}>{`+${more}`}</span> : null}
				</span>
				<span className="group-count tnum">{members.length}</span>
			</span>
			<span className="sr-only">{`${countLabel}, `}</span>
		</>
	);
}
