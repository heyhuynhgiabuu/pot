// Settings-only AI provider mark: inline monochrome SVG logo when available, else a deterministic tinted monogram
// badge using `--av-0..7` (`data-tone`) inside `.provider-mark` so it stays out of First-load JS.
import {
	PROVIDER_LOGOS,
	type ProviderLogo,
	providerInitials,
	providerTone,
} from "./provider-logos.ts";

function logoPaths(logo: ProviderLogo): readonly string[] {
	return "paths" in logo ? logo.paths : [logo.path];
}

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
					viewBox="0 0 24 24"
					width={size}
					height={size}
					fill="currentColor"
					aria-hidden="true"
				>
					{logoPaths(logo).map((d) => (
						<path key={d} d={d} />
					))}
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
