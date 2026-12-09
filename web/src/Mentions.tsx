// Member chips in a room's messages (G1; docs/design.md §13): the members of the open room travel in a context, so the
// Markdown renderer can draw a quiet chip — the member's tiny avatar and the name as written — wherever a message names
// one ("@Scout", "Scout"), without every caller passing them down. Without a room the context is empty and `MentionText`
// is exactly its text. The text stays a React text child: a chip is a span around it.
import { createContext, Fragment, useContext } from "react";
import { Avatar } from "./icons.tsx";
import { splitMentions } from "./mentions.ts";
import type { RoomMember } from "./rooms.ts";

/** A member as the chips need it: the role is only read for the avatar's glyph. */
export type MentionMember = RoomMember & { role?: string };

/** The members of the room being shown (empty outside a room). */
export const MentionsContext = createContext<readonly MentionMember[]>([]);

/** `text` with a chip around each place it names a member of the current room. */
export function MentionText({ text }: { text: string }) {
	const members = useContext(MentionsContext);
	if (members.length === 0) return <>{text}</>;
	return (
		<>
			{splitMentions(text, members).map((part, index) => {
				const who = part.slug === undefined ? undefined : members.find((m) => m.slug === part.slug);
				return who === undefined ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one fixed text
					<Fragment key={index}>{part.text}</Fragment>
				) : (
					// biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one fixed text
					<span className="mention" key={index}>
						<Avatar slug={who.slug} name={who.name} role={who.role} size={20} />
						{part.text}
					</span>
				);
			})}
		</>
	);
}
