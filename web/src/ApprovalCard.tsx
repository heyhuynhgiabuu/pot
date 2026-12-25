// The egress approval card (M3b; docs/design.md "Approval card"): the bot tried to send data to a website and waits for the user.
// A question naming the scope, one plain line, inline essential details (no extra Details click; only long app pack code bodies
// fold), then Allow once and Deny. An answer collapses it to one quiet line that carries the scope; an expired or cancelled card
// collapses the same way. The status shown after a click is the one the server returned, not the one asked for. Host, method and
// path are the bot's own words: React text children only.
import { type RefObject, useId, useRef, useState } from "react";
import { type ApprovalInfo, api, UnauthorizedError } from "./api.ts";
import {
	approvalBotProposal,
	approvalCardId,
	approvalLine,
	approvalPlain,
	approvalReasonLine,
	approvalRuleLine,
	approvalSkillBody,
	approvalTitle,
	approvalUrl,
	BOT_CAN_DO_LINE,
	BOT_CAN_SEE_LINE,
	canAllowHostInChat,
	expiryText,
	SAFETY_LINE,
	WAITING_WORDS,
} from "./approvals.ts";
import { tr } from "./i18n.ts";
import { decisionWords } from "./inbox.ts";

/** Render a pending request or its settled status in chat. */
export function ApprovalCard(props: {
	approval: ApprovalInfo;
	botName: string;
	/** "strip": the small bar above the composer for a card the thread does not hold (a group chat's). */
	variant?: "card" | "strip";
	now?: number;
	onUnauthorized: () => void;
	/** The server's answer arrived (the caller refreshes what waits). */
	onDecided?: (approval: ApprovalInfo) => void;
}) {
	const { botName, variant = "card", onUnauthorized, onDecided } = props;
	const id = useId();
	const [answer, setAnswer] = useState<ApprovalInfo | undefined>();
	const [sending, setSending] = useState(false);
	const [problem, setProblem] = useState<string | undefined>();
	// A ref too: two clicks in one tick both see the same `sending` state, and only one request goes.
	const locked = useRef(false);
	const done = useRef<HTMLParagraphElement>(null);
	const root = useRef<HTMLDivElement>(null);
	// What the stream or a refetch says wins once it is final; the server's answer to our own click covers the gap before it.
	const shown = props.approval.status !== "pending" ? props.approval : (answer ?? props.approval);
	const line = approvalLine(shown);

	const decide = async (decision: "allow" | "deny", scope?: "once" | "chat"): Promise<void> => {
		if (locked.current) return;
		locked.current = true;
		setSending(true);
		setProblem(undefined);
		const hadFocus = root.current?.contains(document.activeElement) === true;
		try {
			const after = await api.decideApproval(
				shown.bot,
				shown.conversation,
				shown.id,
				decision,
				scope,
			);
			setAnswer(after);
			onDecided?.(after);
			// The buttons are gone: keep a keyboard user here, on the line that took their place.
			if (hadFocus) requestAnimationFrame(() => done.current?.focus());
		} catch (cause) {
			locked.current = false;
			if (cause instanceof UnauthorizedError) onUnauthorized();
			else setProblem(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSending(false);
		}
	};

	const expiry = expiryText(shown, props.now ?? Date.now());
	const ruleLine = approvalRuleLine(shown);
	const reasonLine = approvalReasonLine(shown);
	// The full text of a `kind: "skill"` card, ON the card (plain text in a scrollable block): the owner approves what they read.
	const skillBody = approvalSkillBody(shown);
	const botProposal = approvalBotProposal(shown);
	return (
		<div
			className={variant === "strip" ? "approval approval-strip" : "approval"}
			ref={root}
			id={approvalCardId(shown)}
			tabIndex={-1}
		>
			{shown.status === "pending" ? (
				<section className="approval-card" aria-labelledby={`${id}-t`}>
					{variant === "strip" ? <p className="approval-waiting">{tr(WAITING_WORDS)}</p> : null}
					{variant === "strip" && shown.kind !== "tool" ? (
						<>
							<p className="approval-title" id={`${id}-t`}>
								{approvalTitle(botName, shown)}
							</p>
							{ruleLine !== undefined ? <p className="quiet">{ruleLine}</p> : null}
							{reasonLine !== undefined ? <p className="quiet">{reasonLine}</p> : null}
							{shown.jobTitle !== undefined ? (
								<p className="quiet">
									{tr("From the background job “{title}”.", { title: shown.jobTitle })}
								</p>
							) : null}
							{botProposal !== undefined ? <BotProposalBody proposal={botProposal} /> : null}
							{skillBody !== undefined ? (
								<>
									<p className="approval-plain">{approvalPlain(shown)}</p>
									{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a capped, scrolling block must take focus to scroll by keyboard (axe scrollable-region-focusable) */}
									<pre className="approval-skill-body" tabIndex={0}>
										{skillBody}
									</pre>
								</>
							) : null}
							{shown.kind === "app" || shown.kind === "memory" ? (
								<>
									<p className="approval-plain">{approvalPlain(shown)}</p>
									<ApprovalAskDetails approval={shown} botName={botName} expiry={expiry} />
								</>
							) : null}
							{shown.kind === "computer" ? (
								// biome-ignore lint/a11y/noNoninteractiveTabindex: the full preview scrolls by keyboard.
								<pre className="approval-plain" tabIndex={0}>
									{approvalPlain(shown)}
								</pre>
							) : null}
						</>
					) : (
						<ApprovalAskBody
							approval={shown}
							botName={botName}
							expiry={expiry}
							titleId={`${id}-t`}
						/>
					)}
					<div className="approval-actions">
						<button
							type="button"
							className="primary"
							disabled={sending}
							onClick={() => void decide("allow")}
						>
							{decisionWords("allow", shown)}
						</button>
						{canAllowHostInChat(shown) ? (
							<button type="button" disabled={sending} onClick={() => void decide("allow", "chat")}>
								{decisionWords("allow", shown, "chat")}
							</button>
						) : null}
						<button type="button" disabled={sending} onClick={() => void decide("deny")}>
							{decisionWords("deny", shown)}
						</button>
					</div>
					<p className="approval-safe">{tr(SAFETY_LINE)}</p>
					{problem ? (
						<p className="approval-problem" role="alert">
							{problem}
						</p>
					) : null}
				</section>
			) : null}
			{/* Always in the page, so the change from the card to its line is announced. */}
			<p className="approval-done" role="status" tabIndex={-1} ref={done}>
				{line}
				{shown.autoDenied && shown.note ? <span> — {shown.note}</span> : null}
			</p>
		</div>
	);
}

/**
 * The pending ask's whole body — title, rule line, job line, the full address or text and the Details disclosure —
 * shared by the chat ApprovalCard and the Needs you focused card (issue 31) so the two can never drift: the owner
 * always decides from exactly what the card shows, full URL ("(no address)" included) and matched rule.
 */
export function ApprovalAskBody(props: {
	approval: ApprovalInfo;
	botName: string;
	/** `expiryText` of the approval, when it has one. */
	expiry?: string;
	/** The title's id, when the caller labels the section by it (the chat card); omit in the dialog. */
	titleId?: string;
	/** The focused card can focus the request title without activating an action. */
	titleRef?: RefObject<HTMLElement | null>;
}) {
	const { approval, botName, expiry, titleId, titleRef } = props;
	const ruleLine = approvalRuleLine(approval);
	const reasonLine = approvalReasonLine(approval);
	const skillBody = approvalSkillBody(approval);
	const botProposal = approvalBotProposal(approval);
	const Title = titleRef === undefined ? "p" : "h2";
	return (
		<>
			<Title
				className="approval-title"
				id={titleId}
				ref={
					titleRef === undefined
						? undefined
						: (node: HTMLElement | null) => {
								titleRef.current = node;
							}
				}
				tabIndex={titleRef === undefined ? undefined : -1}
			>
				{approvalTitle(botName, approval)}
			</Title>
			{ruleLine !== undefined ? <p className="quiet">{ruleLine}</p> : null}
			{reasonLine !== undefined ? <p className="quiet">{reasonLine}</p> : null}
			{approval.jobTitle !== undefined ? (
				<p className="quiet">
					{tr("From the background job “{title}”.", { title: approval.jobTitle })}
				</p>
			) : null}
			{botProposal !== undefined ? (
				<BotProposalBody proposal={botProposal} />
			) : approval.kind === "computer" ? (
				// biome-ignore lint/a11y/noNoninteractiveTabindex: the full preview scrolls by keyboard.
				<pre className="approval-plain" tabIndex={0}>
					{approvalPlain(approval)}
				</pre>
			) : (
				<p className="approval-plain">{approvalPlain(approval)}</p>
			)}
			{approval.kind === "web" ? (
				<p className="approval-url">{approvalUrl(approval) ?? tr("(no address)")}</p>
			) : null}
			{skillBody !== undefined ? (
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a capped, scrolling block must take focus to scroll by keyboard (axe scrollable-region-focusable)
				<pre className="approval-skill-body" tabIndex={0}>
					{skillBody}
				</pre>
			) : null}
			{botProposal === undefined ? (
				<ApprovalAskDetails approval={approval} botName={botName} expiry={expiry} />
			) : null}
		</>
	);
}

/** A `bot` card's body in plain words: the full role as stored (scrollable), what the bot can do alone, what it can see. */
export function BotProposalBody(props: { proposal: { name: string; role: string } }) {
	return (
		<>
			<p className="approval-plain">{tr("What it will do")}</p>
			{/* biome-ignore lint/a11y/noNoninteractiveTabindex: a capped, scrolling block must take focus to scroll by keyboard (axe scrollable-region-focusable) */}
			<pre className="approval-skill-body" tabIndex={0}>
				{props.proposal.role}
			</pre>
			<p className="approval-plain">{tr("What it can do on its own")}</p>
			<p className="quiet">{tr(BOT_CAN_DO_LINE)}</p>
			<p className="approval-plain">{tr("It can see")}</p>
			<p className="quiet">{tr(BOT_CAN_SEE_LINE)}</p>
		</>
	);
}

/** The pending approval details shown directly on the card (no extra click; only long app pack manifest/code folds). */
export function ApprovalAskDetails(props: {
	approval: ApprovalInfo;
	botName: string;
	/** `expiryText` of the approval, when it has one. */
	expiry?: string;
}) {
	const { approval, expiry } = props;
	if (approval.kind === "tool") {
		return (
			<dl className="approval-meta">
				<dt>{tr("App")}</dt>
				<dd>{approval.host}</dd>
				<dt>{tr("Tool")}</dt>
				<dd>{approval.method}</dd>
				{approval.appApproval !== undefined && approval.pathPreview !== "" ? (
					<>
						<dt>{tr("Arguments")}</dt>
						<dd>{approval.pathPreview}</dd>
					</>
				) : null}
				{expiry ? (
					<>
						<dt>{tr("Expires")}</dt>
						<dd>{expiry}</dd>
					</>
				) : null}
			</dl>
		);
	}
	if (approval.kind === "app") {
		return (
			<>
				<dl className="approval-meta">
					<dt>{tr("App pack")}</dt>
					<dd>{approval.host}</dd>
					<dt>{tr("Action")}</dt>
					<dd>{approval.method}</dd>
					<dt>{tr("Summary")}</dt>
					<dd>{approval.pathPreview}</dd>
					{expiry ? (
						<>
							<dt>{tr("Expires")}</dt>
							<dd>{expiry}</dd>
						</>
					) : null}
				</dl>
				{approval.body ? (
					<details className="approval-details">
						<summary>{tr("Manifest & code")}</summary>
						{/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable technical preview must be keyboard focusable */}
						<pre className="approval-skill-body" tabIndex={0}>
							{approval.body}
						</pre>
					</details>
				) : null}
			</>
		);
	}
	if (approval.kind === "memory") {
		return (
			<>
				{approval.body ? (
					/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable quarantined memory preview must be keyboard focusable */
					<pre className="approval-skill-body" tabIndex={0}>
						{approval.body}
					</pre>
				) : null}
				{expiry ? (
					<p className="quiet approval-expiry">{tr("Expires {expiry}", { expiry })}</p>
				) : null}
			</>
		);
	}
	if (approval.kind === "egress") {
		return (
			<>
				<p className="approval-url">{`${approval.method} ${approval.host}${approval.pathPreview || "/"}`}</p>
				{approval.body ? <p className="quiet">{approval.body}</p> : null}
				{expiry ? (
					<p className="quiet approval-expiry">{tr("Expires {expiry}", { expiry })}</p>
				) : null}
			</>
		);
	}
	return expiry ? (
		<p className="quiet approval-expiry">{tr("Expires {expiry}", { expiry })}</p>
	) : null;
}
