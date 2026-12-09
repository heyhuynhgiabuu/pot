// Lazy-loaded rich preview modal for Markdown (.md/.markdown) and delimited table (.csv/.tsv) Library files (Phase A+ Slice 4).
import { useEffect, useMemo, useState } from "react";
import { Alert } from "./Alert.tsx";
import { displayName as fileDisplayName } from "./attachments.ts";
import {
	filterTableRows,
	parseDelimitedTable,
	sortTableRows,
	type TableSort,
} from "./csv-table.ts";
import { tr, trPlural } from "./i18n.ts";
import { Icon } from "./icons.tsx";
import {
	formatSize,
	LIBRARY_DOC_MAX_BYTES,
	type LibraryFile,
	libraryDocKind,
	libraryFileUrl,
	splitPath,
} from "./library.ts";
import { Modal } from "./Modal.tsx";
import { Markdown } from "./markdown.tsx";

type LoadState =
	| { status: "loading" }
	| { status: "too-large" }
	| { status: "error"; message: string }
	| { status: "ready"; text: string };

/** Modal viewer for `.md`/`.markdown` (via safe `<Markdown>`) and `.csv`/`.tsv` (sortable/searchable `<table>`), capped at 512 KB. */
export function LibraryDocModal(props: {
	slug: string;
	file: LibraryFile;
	onClose: () => void;
	onAttach?: () => void;
	onUnauthorized?: () => void;
}) {
	const { slug, file, onClose, onAttach, onUnauthorized } = props;
	const fileName = fileDisplayName(splitPath(file.path).name);
	const fileUrl = libraryFileUrl(slug, file.path);
	const kind = libraryDocKind(file.path) ?? "markdown";
	const [loadState, setLoadState] = useState<LoadState>(() =>
		file.size > LIBRARY_DOC_MAX_BYTES ? { status: "too-large" } : { status: "loading" },
	);
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<TableSort | undefined>(undefined);
	const [sortAnnouncement, setSortAnnouncement] = useState("");

	useEffect(() => {
		setQuery("");
		setSort(undefined);
		setSortAnnouncement("");
		if (file.size > LIBRARY_DOC_MAX_BYTES) {
			setLoadState({ status: "too-large" });
			return;
		}
		const controller = new AbortController();
		setLoadState({ status: "loading" });
		void fetch(fileUrl, { credentials: "same-origin", signal: controller.signal })
			.then(async (res) => {
				if (res.status === 401) {
					onUnauthorized?.();
					return;
				}
				if (!res.ok) {
					let message = `HTTP ${res.status}`;
					try {
						const json = (await res.json()) as { error?: unknown };
						if (json && typeof json.error === "string" && json.error.trim() !== "") {
							message = json.error;
						}
					} catch {
						// Non-JSON error body: fall back to HTTP status.
					}
					if (!controller.signal.aborted) setLoadState({ status: "error", message });
					return;
				}
				const contentLength = Number(res.headers.get("content-length") ?? "");
				if (Number.isFinite(contentLength) && contentLength > LIBRARY_DOC_MAX_BYTES) {
					if (!controller.signal.aborted) setLoadState({ status: "too-large" });
					return;
				}
				const text = await res.text();
				if (controller.signal.aborted) return;
				if (new TextEncoder().encode(text).byteLength > LIBRARY_DOC_MAX_BYTES) {
					setLoadState({ status: "too-large" });
					return;
				}
				setLoadState({ status: "ready", text });
			})
			.catch((cause: unknown) => {
				if (controller.signal.aborted) return;
				setLoadState({
					status: "error",
					message: cause instanceof Error ? cause.message : String(cause),
				});
			});
		return () => controller.abort();
	}, [fileUrl, file.size, onUnauthorized]);

	const parsedTable = useMemo(() => {
		if (loadState.status !== "ready" || kind === "markdown") return undefined;
		return parseDelimitedTable(loadState.text, kind === "tsv" ? "\t" : ",");
	}, [loadState, kind]);

	const filteredRows = useMemo(() => {
		if (!parsedTable) return [];
		return filterTableRows(parsedTable.rows, query);
	}, [parsedTable, query]);

	const visibleRows = useMemo(() => {
		if (!sort) return filteredRows;
		return sortTableRows(filteredRows, sort.col, sort.dir);
	}, [filteredRows, sort]);

	const toggleSort = (col: number): void => {
		const nextDir: "asc" | "desc" = sort?.col === col && sort.dir === "asc" ? "desc" : "asc";
		setSort({ col, dir: nextDir });
		const headerName = parsedTable?.headers[col]?.trim() || tr("Column {n}", { n: col + 1 });
		setSortAnnouncement(
			tr(
				nextDir === "asc"
					? "Sorted by {column}, ascending, {n} rows"
					: "Sorted by {column}, descending, {n} rows",
				{ column: headerName, n: filteredRows.length },
			),
		);
	};

	return (
		<Modal
			className="modal library-doc-modal"
			labelledBy="library-doc-title"
			onClose={onClose}
			dismissOnBackdrop
		>
			<div className="modal-head library-doc-head">
				<div className="library-doc-meta">
					<h2 id="library-doc-title">{fileName}</h2>
					<span className="library-doc-size quiet tnum">{formatSize(file.size)}</span>
				</div>
				<div className="library-doc-actions">
					{onAttach ? (
						<button
							type="button"
							className="ghost small"
							onClick={() => {
								onAttach();
								onClose();
							}}
						>
							{tr("Attach to chat")}
						</button>
					) : null}
					<a className="library-doc-download" href={fileUrl} download={fileName}>
						<Icon name="install" size={14} />
						{tr("Download")}
					</a>
					<button type="button" className="ghost small" onClick={onClose}>
						{tr("Close")}
					</button>
				</div>
			</div>

			{loadState.status === "loading" ? (
				<p className="quiet library-doc-status" role="status">
					{tr("Loading…")}
				</p>
			) : null}

			{loadState.status === "too-large" ? (
				<div className="library-doc-too-large">
					<p>{tr("This file is too large to preview here.")}</p>
					<a className="library-doc-download-cta" href={fileUrl} download={fileName}>
						<Icon name="install" size={14} />
						{tr("Download")}
					</a>
				</div>
			) : null}

			{loadState.status === "error" ? (
				<Alert message={tr("Couldn't open the file.")} details={loadState.message} live />
			) : null}

			{loadState.status === "ready" && kind === "markdown" ? (
				<div className="library-doc-body library-doc-md">
					<Markdown text={loadState.text} />
				</div>
			) : null}

			{loadState.status === "ready" && parsedTable ? (
				parsedTable.headers.length === 0 ? (
					<p className="quiet library-doc-status">{tr("This file is empty.")}</p>
				) : (
					<div className="library-doc-body">
						<div className="library-doc-toolbar">
							<label className="sr-only" htmlFor="library-table-search">
								{tr("Filter rows")}
							</label>
							<input
								id="library-table-search"
								type="search"
								className="library-table-search"
								value={query}
								onChange={(event) => setQuery(event.target.value)}
								placeholder={tr("Filter rows…")}
							/>
							<span className="library-doc-count quiet tnum">
								{query.trim() === ""
									? trPlural(parsedTable.rows.length, "{n} row", "{n} rows")
									: tr("{shown} of {total} rows", {
											shown: visibleRows.length,
											total: parsedTable.rows.length,
										})}
							</span>
						</div>
						<div className="sr-only" role="status">
							{sortAnnouncement}
						</div>
						<section
							className="library-table-wrap"
							aria-labelledby="library-doc-title"
							// biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard-scrollable overflow table region
							tabIndex={0}
						>
							<table className="library-table">
								<caption className="sr-only">{fileName}</caption>
								<thead>
									<tr>
										{parsedTable.headers.map((header, colIndex) => {
											const sorted = sort?.col === colIndex ? sort.dir : undefined;
											const ariaSort =
												sorted === "asc"
													? "ascending"
													: sorted === "desc"
														? "descending"
														: undefined;
											return (
												// biome-ignore lint/suspicious/noArrayIndexKey: column headers are fixed per parsed file
												<th key={colIndex} scope="col" aria-sort={ariaSort}>
													<button
														type="button"
														className="library-sort-btn"
														onClick={() => toggleSort(colIndex)}
													>
														<span>{header || tr("Column {n}", { n: colIndex + 1 })}</span>
														<span className="library-sort-ind" aria-hidden="true">
															{sorted === "asc" ? "▲" : sorted === "desc" ? "▼" : "↕"}
														</span>
													</button>
												</th>
											);
										})}
									</tr>
								</thead>
								<tbody>
									{visibleRows.map((row) => (
										<tr key={row.index}>
											{row.cells.map((cell, cellIndex) => (
												// biome-ignore lint/suspicious/noArrayIndexKey: cell order matches fixed header columns
												<td key={cellIndex}>{cell}</td>
											))}
										</tr>
									))}
								</tbody>
							</table>
						</section>
					</div>
				)
			) : null}
		</Modal>
	);
}
