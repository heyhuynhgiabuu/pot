// Parser and liveness check for `<dataDir>/state/server.json` (mirrors `src/web/signin-store.ts`).
#if os(macOS)
import Darwin
#endif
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

	/// Format origin components as canonical lowercase `scheme://host[:port]` (IPv6 RFC-5952 bracketed, default ports omitted).
	public static func canonicalOrigin(scheme rawScheme: String, host rawHost: String, port: Int?) -> String? {
		let scheme = rawScheme.lowercased()
		let host = rawHost.lowercased()
		guard !scheme.isEmpty, !host.isEmpty else {
			return nil
		}
		let formattedHost: String
		if host.contains(":") || host.hasPrefix("[") || host.hasSuffix("]") {
			let inner: String
			if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 2 {
				inner = String(host.dropFirst().dropLast())
			} else if !host.contains("[") && !host.contains("]") {
				inner = host
			} else {
				return nil
			}
			guard let compressed = canonicalIPv6(inner) else {
				return nil
			}
			formattedHost = "[\(compressed)]"
		} else {
			for scalar in host.unicodeScalars {
				let v = scalar.value
				if v <= 0x20 || v == 0x7F {
					return nil
				}
				switch v {
				case 0x25, 0x40, 0x2F, 0x5C, 0x3F, 0x23, 0x3A:
					return nil
				default:
					break
				}
			}
			formattedHost = host
		}
		if let port, port != 0,
			!((scheme == "http" && port == 80) || (scheme == "https" && port == 443))
		{
			return "\(scheme)://\(formattedHost):\(port)"
		}
		return "\(scheme)://\(formattedHost)"
	}

	/// Parse an unbracketed IPv6 literal strictly (RFC 4291) and format it in RFC-5952 canonical lowercase form.
	public static func canonicalIPv6(_ input: String) -> String? {
		guard !input.isEmpty, !input.contains("%") else { return nil }
		let doubleColonParts = input.components(separatedBy: "::")
		guard doubleColonParts.count <= 2 else { return nil }

		func parseGroups(_ text: String, allowIPv4Tail: Bool) -> [UInt16]? {
			if text.isEmpty { return [] }
			let tokens = text.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
			var out: [UInt16] = []
			for (idx, token) in tokens.enumerated() {
				if token.isEmpty { return nil }
				if token.contains(".") {
					guard allowIPv4Tail, idx == tokens.count - 1 else { return nil }
					let octets = token.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
					guard octets.count == 4 else { return nil }
					var bytes: [UInt8] = []
					for octet in octets {
						guard !octet.isEmpty,
							octet.count <= 3,
							!(octet.count > 1 && octet.hasPrefix("0")),
							octet.unicodeScalars.allSatisfy({ $0.value >= 0x30 && $0.value <= 0x39 }),
							let value = Int(octet),
							(0...255).contains(value)
						else {
							return nil
						}
						bytes.append(UInt8(value))
					}
					out.append((UInt16(bytes[0]) << 8) | UInt16(bytes[1]))
					out.append((UInt16(bytes[2]) << 8) | UInt16(bytes[3]))
					continue
				}
				guard (1...4).contains(token.count),
					token.unicodeScalars.allSatisfy({
						($0.value >= 0x30 && $0.value <= 0x39)
							|| ($0.value >= 0x41 && $0.value <= 0x46)
							|| ($0.value >= 0x61 && $0.value <= 0x66)
					}),
					let value = UInt16(token, radix: 16)
				else {
					return nil
				}
				out.append(value)
			}
			return out
		}

		let groups: [UInt16]
		if doubleColonParts.count == 2 {
			guard let left = parseGroups(doubleColonParts[0], allowIPv4Tail: false),
				let right = parseGroups(doubleColonParts[1], allowIPv4Tail: true),
				left.count + right.count < 8
			else {
				return nil
			}
			let zeros = Array(repeating: UInt16(0), count: 8 - left.count - right.count)
			groups = left + zeros + right
		} else {
			guard let parsed = parseGroups(input, allowIPv4Tail: true), parsed.count == 8 else {
				return nil
			}
			groups = parsed
		}

		// RFC 5952 §4.2: compress the longest run of >= 2 zero groups (first run wins ties).
		var bestStart = -1
		var bestLen = 0
		var curStart = -1
		var curLen = 0
		for i in 0..<8 {
			if groups[i] == 0 {
				if curStart == -1 { curStart = i; curLen = 1 } else { curLen += 1 }
				if curLen > bestLen {
					bestStart = curStart
					bestLen = curLen
				}
			} else {
				curStart = -1
				curLen = 0
			}
		}
		if bestLen < 2 {
			return groups.map { String($0, radix: 16) }.joined(separator: ":")
		}
		let leftStr = groups[..<bestStart].map { String($0, radix: 16) }.joined(separator: ":")
		let rightStr = groups[(bestStart + bestLen)...].map { String($0, radix: 16) }.joined(separator: ":")
		return "\(leftStr)::\(rightStr)"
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

	#if os(macOS)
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
	#endif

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

	#if os(macOS)
	/// POSIX liveness check matching `src/web/signin-store.ts` (`isPidAlive`).
	public static func isProcessAlive(_ pid: Int32) -> Bool {
		guard pid > 0 else { return false }
		if kill(pid, 0) == 0 {
			return true
		}
		return errno == EPERM
	}
	#endif
}
