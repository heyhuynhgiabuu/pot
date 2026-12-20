// Parser and liveness check for `<dataDir>/state/server.json` (mirrors `src/web/signin-store.ts`).
import Darwin
import Foundation

/// Live Pot server metadata stored in `<stateDir>/server.json`.
public struct PotServerInfo: Sendable, Equatable {
	public let url: URL
	public let pid: Int32

	public init(url: URL, pid: Int32) {
		self.url = url
		self.pid = pid
	}

	/// Canonical origin (`scheme://host[:port]`) for strict same-origin navigation checks.
	public var origin: String? {
		Self.canonicalOrigin(of: url)
	}

	/// Format `url` as canonical lowercase `scheme://host[:port]` (IPv6 bracketed, default ports omitted).
	public static func canonicalOrigin(of url: URL) -> String? {
		guard let scheme = url.scheme, let host = url.host else {
			return nil
		}
		return canonicalOrigin(scheme: scheme, host: host, port: url.port)
	}

	/// Format origin components as canonical lowercase `scheme://host[:port]` (IPv6 bracketed, default ports omitted).
	public static func canonicalOrigin(scheme rawScheme: String, host rawHost: String, port: Int?) -> String? {
		let scheme = rawScheme.lowercased()
		let host = rawHost.lowercased()
		guard !scheme.isEmpty, !host.isEmpty else {
			return nil
		}
		let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
		if let port, port != 0,
			!((scheme == "http" && port == 80) || (scheme == "https" && port == 443))
		{
			return "\(scheme)://\(formattedHost):\(port)"
		}
		return "\(scheme)://\(formattedHost)"
	}

	/// True when both URLs are valid `http`/`https` URLs with an identical canonical origin (never true for `nil == nil`).
	public static func hasSameCanonicalOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
		guard isAllowedServerURL(lhs), isAllowedServerURL(rhs),
			let left = canonicalOrigin(of: lhs),
			let right = canonicalOrigin(of: rhs)
		else {
			return false
		}
		return left == right
	}

	/// Parse `server.json` bytes strictly: requires http/https scheme, host, and positive PID.
	public static func parse(data: Data) -> PotServerInfo? {
		guard
			let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
			let urlText = object["url"] as? String,
			let pidNumber = object["pid"] as? NSNumber,
			CFGetTypeID(pidNumber) != CFBooleanGetTypeID()
		else {
			return nil
		}
		let pidDouble = pidNumber.doubleValue
		guard pidDouble.isFinite, pidDouble == pidDouble.rounded(), pidDouble > 0, pidDouble <= Double(Int32.max) else {
			return nil
		}
		guard let url = URL(string: urlText), isAllowedServerURL(url) else {
			return nil
		}
		return PotServerInfo(url: url, pid: Int32(pidDouble))
	}

	/// Read and verify `<serverJsonURL>` is alive (`kill(pid, 0)` treats `EPERM` as alive).
	public static func readLive(
		from serverJsonURL: URL,
		isAlive: (Int32) -> Bool = isProcessAlive
	) -> PotServerInfo? {
		guard let data = try? Data(contentsOf: serverJsonURL), let info = parse(data: data) else {
			return nil
		}
		return isAlive(info.pid) ? info : nil
	}

	/// Returns true when `url` is an absolute `http:` or `https:` URL with a non-empty host.
	public static func isAllowedServerURL(_ url: URL) -> Bool {
		guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
			return false
		}
		guard let host = url.host, !host.isEmpty else {
			return false
		}
		return true
	}

	/// Returns true when `url` points at a loopback host (`127.0.0.0/8`, `localhost`, `::1`).
	public static func isLoopbackURL(_ url: URL) -> Bool {
		guard isAllowedServerURL(url), let rawHost = url.host?.lowercased() else {
			return false
		}
		let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
		if host == "localhost" || host == "::1" {
			return true
		}
		let octets = host.split(separator: ".", omittingEmptySubsequences: false)
		guard octets.count == 4 else { return false }
		let numbers = octets.compactMap { part -> Int? in
			guard !part.isEmpty, part.allSatisfy(\.isASCII), part.allSatisfy(\.isNumber) else { return nil }
			guard let value = Int(part), (0...255).contains(value) else { return nil }
			return value
		}
		return numbers.count == 4 && numbers[0] == 127
	}

	/// POSIX liveness check matching `src/web/signin-store.ts` (`isPidAlive`).
	public static func isProcessAlive(_ pid: Int32) -> Bool {
		guard pid > 0 else { return false }
		if kill(pid, 0) == 0 {
			return true
		}
		return errno == EPERM
	}
}
