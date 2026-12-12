// Compact horizontal strip of external web sources cited or fetched for one assistant reply (PR 4).
import {
	normalizeWebSources,
	sourceHost,
	sourceMonogram,
	sourceTone,
	type WebSourceDto,
} from "../../src/shared/web-sources.ts";
import { tr } from "./i18n.ts";

/** Render deduplicated domain-badged source pills below a grounded assistant reply; opens external links in Side Pane on click. */
export function SourcesStrip(props: { sources: readonly WebSourceDto[] }) {
	const items = normalizeWebSources(props.sources);
	if (items.length === 0) return null;
	return (
		<nav className="sources-strip" aria-label={tr("Sources")}>
			<div className="sources-head">{tr("Sources")}</div>
			<div className="sources-list">
				{items.map((item) => {
					const host = sourceHost(item.url);
					const tone = String(sourceTone(host || item.url));
					const title = item.title && item.title !== host ? item.title : undefined;
					return (
						<a
							key={item.url}
							className="source-pill"
							href={item.url}
							target="_blank"
							rel="noopener noreferrer"
							title={title ? `${title} (${host})` : host}
						>
							<span className="source-badge" data-tone={tone} aria-hidden="true">
								{sourceMonogram(host)}
							</span>
							<span className="source-meta">
								<span className="source-title">{title ?? host}</span>
								{title ? <span className="source-host">{host}</span> : null}
							</span>
						</a>
					);
				})}
			</div>
		</nav>
	);
}
