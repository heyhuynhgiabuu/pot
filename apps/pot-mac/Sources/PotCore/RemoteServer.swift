// Cross-platform remote HTTPS server parsing, target persistence, and safe display URL helpers (pure Foundation).
import Foundation

/// Operating mode of a Pot client window.
public enum WindowMode: String, Sendable, Equatable {
	case local
	case remote
}

/// Configured Pot server target persisted across launches (never stores one-time sign-in tokens).
public enum ServerTarget: Sendable, Equatable {
	case local
	case remote(origin: URL)

	/// Window mode corresponding to this target.
	public var mode: WindowMode {
		switch self {
		case .local: return .local
		case .remote: return .remote
		}
	}

	/// Canonical HTTPS origin when targeting a remote server.
	public var remoteOrigin: URL? {
		switch self {
		case .local: return nil
		case .remote(let origin): return origin
		}
	}

	/// Plain `host[:port]` text (IPv6 bracketed, `:443` omitted) for titles and menus.
	public var displayHost: String? {
		guard case .remote(let origin) = self,
			let canonical = PotServerInfo.canonicalOrigin(of: origin),
			canonical.lowercased().hasPrefix("https://")
		else {
			return nil
		}
		return String(canonical.dropFirst("https://".count))
	}
}

/// Result of validating user-entered remote connection input (either bare origin or one-time `/signin?token=` link).
public struct ParsedRemoteConnection: Sendable, Equatable {
	/// Canonical `https://host[:port]` origin persisted by `ServerTargetStore`.
	public let origin: URL
	/// Optional one-time `/signin?token=...` URL (kept in memory only for the initial navigation).
	public let signInURL: URL?

	public init(origin: URL, signInURL: URL?) {
		self.origin = origin
		self.signInURL = signInURL
	}
}

/// Result of resolving the startup server target from environment and persisted preferences.
public enum ServerTargetResolution: Sendable, Equatable {
	case resolved(ServerTarget)
	case invalidEnvironment(String)
}

/// Strict validators matching `src/web/signin-store.ts` (`parseHttpsOrigin`) without storing tokens.
public enum RemoteServer {
	/// Validate and return a canonical `https://host[:port]` origin URL (no userinfo, path, query, fragment, or port 0).
	public static func parseHttpsOrigin(_ raw: String) -> URL? {
		guard let trimmed = Self.trimInput(raw) else { return nil }
		// Reject compatibility-mapped percent characters (e.g. U+FF05, U+FE6A) before Foundation URL can decode them.
		guard !trimmed.precomposedStringWithCompatibilityMapping.contains("%") else { return nil }
		for scalar in trimmed.unicodeScalars {
			let v = scalar.value
			if v <= 0x1F || v == 0x7F || v == 0x40 || v == 0x5C || v == 0x3F || v == 0x23 || v == 0x25 {
				return nil
			}
			if scalar.properties.isWhitespace {
				return nil
			}
		}
		guard trimmed.lowercased().hasPrefix("https://") else { return nil }
		let afterScheme = trimmed.dropFirst("https://".count)
		guard !afterScheme.isEmpty else { return nil }
		let authority: Substring
		if let slash = afterScheme.firstIndex(of: "/") {
			guard slash == afterScheme.index(before: afterScheme.endIndex) else { return nil }
			authority = afterScheme[..<slash]
		} else {
			authority = afterScheme
		}
		guard let (rawHost, port) = parseAuthority(authority) else { return nil }
		guard let components = URLComponents(string: trimmed),
			components.scheme?.lowercased() == "https",
			components.user == nil,
			components.password == nil,
			let compHost = components.host,
			!compHost.isEmpty,
			components.query == nil,
			components.fragment == nil,
			components.path.isEmpty || components.path == "/"
		else {
			return nil
		}
		guard let preliminary = PotServerInfo.canonicalOrigin(scheme: "https", host: rawHost, port: port),
			let preliminaryURL = URL(string: preliminary),
			let finalHost = preliminaryURL.host,
			!finalHost.isEmpty
		else {
			return nil
		}
		// Validate IPv4/numeric rules and strict ASCII host scalars after URL/IDNA compatibility mapping.
		if !finalHost.contains(":") && !finalHost.hasPrefix("[") {
			if !Self.isAllowedNormalizedASCIIHost(finalHost) || Self.isInvalidOrNonCanonicalIPv4Host(finalHost) {
				return nil
			}
		}
		guard let canonical = PotServerInfo.canonicalOrigin(scheme: "https", host: finalHost, port: port),
			let result = URL(string: canonical),
			result.scheme?.lowercased() == "https",
			result.user == nil,
			result.password == nil,
			result.path.isEmpty,
			result.query == nil,
			result.fragment == nil,
			let resultHost = result.host,
			!resultHost.isEmpty,
			!result.absoluteString.contains("%")
		else {
			return nil
		}
		return result
	}

	/// Parse either a bare `https://` origin or a full one-time `https://<host[:port]>/signin?token=<token>` link.
	public static func parseConnectionInput(_ raw: String) -> ParsedRemoteConnection? {
		guard let trimmed = Self.trimInput(raw) else { return nil }
		for scalar in trimmed.unicodeScalars {
			let v = scalar.value
			if v <= 0x1F || v == 0x7F || v == 0x40 || v == 0x5C || v == 0x23 {
				return nil
			}
			if scalar.properties.isWhitespace {
				return nil
			}
		}
		if let qIndex = trimmed.firstIndex(of: "?") {
			guard trimmed.lowercased().hasPrefix("https://") else { return nil }
			let basePart = trimmed[..<qIndex]
			let queryPart = trimmed[trimmed.index(after: qIndex)...]
			guard !queryPart.contains("?"), !queryPart.contains("&"), queryPart.hasPrefix("token=") else {
				return nil
			}
			guard basePart.hasSuffix("/signin") else { return nil }
			let originPart = String(basePart.dropLast("/signin".count))
			guard !originPart.hasSuffix("/"),
				let origin = parseHttpsOrigin(originPart),
				origin.path.isEmpty,
				origin.user == nil,
				origin.password == nil
			else {
				return nil
			}
			let rawToken = String(queryPart.dropFirst("token=".count))
			guard let cleanToken = DaemonController.parseLoginToken(stdout: rawToken), cleanToken == rawToken else {
				return nil
			}
			guard let signInURL = URL(string: "\(origin.absoluteString)/signin?token=\(cleanToken)") else {
				return nil
			}
			return ParsedRemoteConnection(origin: origin, signInURL: signInURL)
		}
		guard let origin = parseHttpsOrigin(trimmed) else { return nil }
		return ParsedRemoteConnection(origin: origin, signInURL: nil)
	}

	/// Return a safe URL for menus / browser handoff, never exposing foreign origins, userinfo, `/signin`, or token queries/fragments.
	public static func safeDisplayURL(webViewURL: URL?, canonicalOrigin: URL?) -> URL? {
		guard let canonicalOrigin else { return nil }
		guard let webViewURL else { return canonicalOrigin }
		if !PotServerInfo.hasSameCanonicalOrigin(webViewURL, canonicalOrigin) {
			return canonicalOrigin
		}
		var decodedFragment = webViewURL.fragment ?? ""
		var stable = false
		for _ in 0..<3 {
			guard let next = decodedFragment.removingPercentEncoding else {
				return canonicalOrigin
			}
			if next == decodedFragment {
				stable = true
				break
			}
			decodedFragment = next
		}
		if !stable, decodedFragment.removingPercentEncoding != decodedFragment {
			return canonicalOrigin
		}
		let normalizedFragment = decodedFragment.lowercased()
		if webViewURL.user != nil
			|| webViewURL.password != nil
			|| webViewURL.path.split(separator: "/") == ["signin"]
			|| webViewURL.query != nil
			|| normalizedFragment.contains("token=")
		{
			return canonicalOrigin
		}
		return webViewURL
	}

	private static func parseAuthority(_ authority: Substring) -> (host: String, port: Int?)? {
		guard !authority.isEmpty else { return nil }
		let hostPart: Substring
		let portPart: Substring?
		if authority.hasPrefix("[") {
			guard let close = authority.firstIndex(of: "]") else { return nil }
			let inner = String(authority[authority.index(after: authority.startIndex)..<close])
			guard let compressed = PotServerInfo.canonicalIPv6(inner) else { return nil }
			hostPart = Substring("[\(compressed)]")
			let rest = authority[authority.index(after: close)...]
			if rest.isEmpty {
				portPart = nil
			} else if rest.hasPrefix(":") {
				portPart = rest.dropFirst()
			} else {
				return nil
			}
		} else {
			guard !authority.contains("["), !authority.contains("]") else { return nil }
			if let colon = authority.firstIndex(of: ":") {
				hostPart = authority[..<colon]
				let rest = authority[authority.index(after: colon)...]
				guard !rest.contains(":") else { return nil }
				portPart = rest
			} else {
				hostPart = authority
				portPart = nil
			}
		}
		guard !hostPart.isEmpty else { return nil }
		if let portPart {
			guard !portPart.isEmpty,
				!portPart.hasPrefix("0"),
				portPart.unicodeScalars.allSatisfy({ $0.value >= 0x30 && $0.value <= 0x39 }),
				let port = Int(portPart),
				(1...65535).contains(port)
			else {
				return nil
			}
			return (String(hostPart), port)
		}
		return (String(hostPart), nil)
	}

	private static func trimInput(_ raw: String) -> String? {
		// Reject U+0085 (NEL) and U+200B (ZWSP) pre-trim so Foundation matches JS String.prototype.trim().
		if raw.unicodeScalars.contains(where: { $0.value == 0x85 || $0.value == 0x200B }) {
			return nil
		}
		let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
		return trimmed.isEmpty ? nil : trimmed
	}

	private static func isAllowedNormalizedASCIIHost(_ host: String) -> Bool {
		for scalar in host.unicodeScalars {
			let v = scalar.value
			if v <= 0x20 || v >= 0x7F {
				return false
			}
			switch v {
			case 0x25, 0x40, 0x2F, 0x5C, 0x3F, 0x23, 0x3A, 0x5B, 0x5D, 0x3C, 0x3E, 0x5E, 0x7C:
				// % @ / \ ? # : [ ] < > ^ |
				return false
			default:
				break
			}
		}
		return true
	}

	private static func isInvalidOrNonCanonicalIPv4Host(_ host: String) -> Bool {
		let hasTrailingDot = host.hasSuffix(".")
		let trimmedDot = hasTrailingDot ? host.dropLast() : Substring(host)
		let labels = trimmedDot.split(separator: ".", omittingEmptySubsequences: false)
		guard !labels.isEmpty else { return true }
		let isNumericOrHex: (Substring) -> Bool = { label in
			guard !label.isEmpty else { return false }
			let lower = label.lowercased()
			if lower.hasPrefix("0x") {
				return lower.dropFirst(2).unicodeScalars.allSatisfy {
					($0.value >= 0x30 && $0.value <= 0x39) || ($0.value >= 0x61 && $0.value <= 0x66)
				}
			}
			return label.unicodeScalars.allSatisfy { $0.value >= 0x30 && $0.value <= 0x39 }
		}
		guard let last = labels.last, isNumericOrHex(last) else { return false }
		// WHATWG "ends in a number": reject non-4-label numeric/hex hosts and any IPv4 trailing dot.
		if labels.count != 4 || hasTrailingDot {
			return true
		}
		return labels.contains { label in
			let lower = label.lowercased()
			if lower.hasPrefix("0x") { return true }
			guard !label.isEmpty,
				!(label.count > 1 && label.hasPrefix("0")),
				label.unicodeScalars.allSatisfy({ $0.value >= 0x30 && $0.value <= 0x39 }),
				let octet = Int(label),
				(0...255).contains(octet)
			else {
				return true
			}
			return false
		}
	}
}

/// Persists only Local vs canonical Remote `https:` origin (never stores one-time sign-in links or tokens).
public struct ServerTargetStore: Sendable {
	public static let modeKey = "pot.serverMode"
	public static let remoteOriginKey = "pot.remoteOrigin"

	private let read: @Sendable (String) -> String?
	private let write: @Sendable (String?, String) -> Void

	public init(
		read: @escaping @Sendable (String) -> String?,
		write: @escaping @Sendable (String?, String) -> Void
	) {
		self.read = read
		self.write = write
	}

	/// Default store backed by `UserDefaults.standard`.
	public static func standard() -> ServerTargetStore {
		ServerTargetStore(
			read: { UserDefaults.standard.string(forKey: $0) },
			write: { value, key in
				if let value {
					UserDefaults.standard.set(value, forKey: key)
				} else {
					UserDefaults.standard.removeObject(forKey: key)
				}
			}
		)
	}

	/// Resolve the active target, honoring `POT_REMOTE_URL` (fail closed on invalid non-empty values; never persisted).
	public func resolve(environment: [String: String] = ProcessInfo.processInfo.environment) -> ServerTargetResolution {
		if let raw = environment["POT_REMOTE_URL"], !raw.isEmpty {
			let hasForbiddenTrim = raw.unicodeScalars.contains { $0.value == 0x85 || $0.value == 0x200B }
			if hasForbiddenTrim || !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
				guard let origin = RemoteServer.parseHttpsOrigin(raw) else {
					return .invalidEnvironment(
						"POT_REMOTE_URL must be an https:// origin without path, query, or fragment."
					)
				}
				return .resolved(.remote(origin: origin))
			}
		}
		if read(Self.modeKey) == WindowMode.remote.rawValue {
			if let rawOrigin = read(Self.remoteOriginKey), let origin = RemoteServer.parseHttpsOrigin(rawOrigin) {
				return .resolved(.remote(origin: origin))
			}
			write(nil, Self.remoteOriginKey)
			write(WindowMode.local.rawValue, Self.modeKey)
			return .resolved(.local)
		}
		return .resolved(.local)
	}

	/// Last validated canonical remote origin for pre-filling the Connect dialog (never contains a token).
	public func lastRemoteOrigin() -> URL? {
		guard let raw = read(Self.remoteOriginKey) else { return nil }
		return RemoteServer.parseHttpsOrigin(raw)
	}

	/// Persist the chosen mode and (for valid `.remote`) canonical origin only.
	public func save(_ target: ServerTarget) {
		switch target {
		case .local:
			write(WindowMode.local.rawValue, Self.modeKey)
			if let raw = read(Self.remoteOriginKey), RemoteServer.parseHttpsOrigin(raw) == nil {
				write(nil, Self.remoteOriginKey)
			}
		case .remote(let origin):
			guard let clean = RemoteServer.parseHttpsOrigin(origin.absoluteString) else {
				write(nil, Self.remoteOriginKey)
				write(WindowMode.local.rawValue, Self.modeKey)
				return
			}
			write(clean.absoluteString, Self.remoteOriginKey)
			write(WindowMode.remote.rawValue, Self.modeKey)
		}
	}
}
