// Settings-only AI provider mark: inline monochrome SVG logo sourced from upstream brand SVGs when available, else a
// deterministic tinted monogram badge using `--av-0..7` (`data-tone`) inside `.provider-mark` (out of First-load JS).
import {
	PROVIDER_LOGOS,
	type ProviderLogo,
	type ProviderLogoPath,
	providerInitials,
	providerTone,
} from "./provider-logos.ts";

/** Provider mark rendered inside `.provider-mark`: brand SVG when known, else a tinted monogram badge. */
export function ProviderMark({
	id,
	name,
	size = 16,
}: {
	id: string;
	name?: string;
	size?: 16 | 20;
}) {
	if (Object.hasOwn(PROVIDER_LOGOS, id)) {
		const logo = PROVIDER_LOGOS[id];
		if (logo) {
			return (
				<svg
					className="provider-logo"
					viewBox={logo.viewBox ?? "0 0 24 24"}
					width={size}
					height={size}
					fill="currentColor"
					fillRule={logo.fillRule}
					clipRule={logo.fillRule}
					aria-hidden="true"
				>
					{logoPaths(logo).map((entry) =>
						typeof entry === "string" ? (
							<path key={entry} d={entry} />
						) : (
							<path key={entry.d} d={entry.d} fillRule={entry.fillRule} clipRule={entry.fillRule} />
						),
					)}
				</svg>
			);
		}
	}
	return (
		<span className="provider-badge" data-tone={providerTone(id)}>
			{providerInitials(name, id)}
		</span>
	);
}

function logoPaths(logo: ProviderLogo): readonly ProviderLogoPath[] {
	return "paths" in logo ? logo.paths : [logo.path];
}
