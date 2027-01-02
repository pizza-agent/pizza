import AuthenticationServices
import CryptoKit
import UIKit

struct PizzaUser: Codable, Equatable {
	let id: String
	var displayName: String
	var avatarUrl: String?
	var createdAt: Int64?
}

struct PizzaSession: Codable {
	let token: String
	var user: PizzaUser
	let expiresAt: Double
	// Local to this Keychain session. Ignore any value sent by the identity service.
	var taskSharingVersion: Int?
	var lastComputerSource: String?

	var expired: Bool { expiresAt <= Date.now.timeIntervalSince1970 * 1000 }
}

enum LoginError: LocalizedError {
	case cancelled, invalid, different, expired, storage, unavailable, timeout, exchange
	var errorDescription: String? {
		switch self {
		case .cancelled: String(localized: "Sign-in canceled.")
		case .invalid: String(localized: "Couldn’t verify your sign-in. Please sign in again.")
		case .different: String(localized: "You authorized a different account. Switch back to the original account. Your account hasn’t been deleted.")
		case .expired: String(localized: "Your session expired. Sign in again.")
		case .storage: String(localized: "Can’t access the Keychain on this iPhone.")
		case .unavailable: String(localized: "Can’t connect to Pizza. Try again later.")
		case .timeout: String(localized: "Sign-in timed out. Try again.")
		case .exchange: String(localized: "Pizza received your authorization but couldn’t finish signing in. Check your connection and try again.")
		}
	}
}

// Never follow an account API redirect with an authorization header or a Clerk grant.
private final class NoRedirect: NSObject, URLSessionTaskDelegate {
	func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
		newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
		completionHandler(nil)
	}
}

enum AccountAPI {
	static let origin: URL = {
		#if DEBUG && targetEnvironment(simulator)
		if let port = ProcessInfo.processInfo.environment["PIZZA_TEST_WORKER_PORT"].flatMap(UInt16.init) {
			return URL(string: "http://127.0.0.1:\(port)")!
		}
		#endif
		return URL(string: "https://pizza.hertzbeat.com")!
	}()
	static let transport = URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil)

	static func post(_ operation: String, _ body: [String: Any], token: String? = nil) async throws -> Data {
		var request = URLRequest(url: origin.appending(path: "api/account/\(operation)"), timeoutInterval: 15)
		request.httpMethod = "POST"
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
		request.httpBody = try JSONSerialization.data(withJSONObject: body)
		let (data, response) = try await transport.data(for: request)
		switch (response as? HTTPURLResponse)?.statusCode {
		case 200: return data
		case 401:
			let reason = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
			throw token == nil || reason == "authorization" ? LoginError.invalid : LoginError.expired
		case 403 where operation == "delete": throw LoginError.different
		default: throw LoginError.unavailable
		}
	}

	private static var item: [String: Any] {
		[kSecClass as String: kSecClassGenericPassword,
		 kSecAttrService as String: "ai.pizza.ios.account",
		 kSecAttrAccount as String: origin.absoluteString]
	}

	static func read() throws -> PizzaSession? {
		var query = item
		query[kSecReturnData as String] = true
		var result: CFTypeRef?
		let status = SecItemCopyMatching(query as CFDictionary, &result)
		if status == errSecItemNotFound { return nil }
		guard status == errSecSuccess, let data = result as? Data else { throw LoginError.storage }
		return try JSONDecoder().decode(PizzaSession.self, from: data)
	}

	static func save(_ session: PizzaSession?) throws {
		guard let session else {
			let status = SecItemDelete(item as CFDictionary)
			guard status == errSecSuccess || status == errSecItemNotFound else { throw LoginError.storage }
			return
		}
		let data = try JSONEncoder().encode(session)
		let update = [kSecValueData as String: data]
		let status = SecItemUpdate(item as CFDictionary, update as CFDictionary)
		if status == errSecSuccess { return }
		guard status == errSecItemNotFound else { throw LoginError.storage }
		var attributes = item
		attributes[kSecValueData as String] = data
		attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
		guard SecItemAdd(attributes as CFDictionary, nil) == errSecSuccess else { throw LoginError.storage }
	}
}

private extension Data {
	var base64URL: String {
		base64EncodedString().replacingOccurrences(of: "+", with: "-")
			.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
	}
}

// Both the browser and the short-lived return channel feed the same active
// attempt. Neither can skip the state check or the subsequent PKCE exchange.
@MainActor
final class PizzaLogin: NSObject, ASWebAuthenticationPresentationContextProviding {
	private struct Config: Decodable {
		let issuer: String
		let clientId: String
		let redirectUri: String
		let handoff: Bool?
	}

	private let verifier = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).base64URL }
	private let returnKey = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).base64URL }
	private var session: ASWebAuthenticationSession?
	private var window: UIWindow?
	private var callback: CheckedContinuation<URL, Error>?
	private var timeout: Task<Void, Never>?
	private var receiver: Task<Void, Never>?

	func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
		// Captured before start, even if the system consent alert becomes key.
		window ?? ASPresentationAnchor()
	}

	func cancel() { finish(.failure(CancellationError())) }

	private func finish(_ result: Result<URL, Error>, dismissBrowser: Bool = false) {
		guard let callback else { return }
		self.callback = nil
		receiver?.cancel()
		receiver = nil
		timeout?.cancel()
		timeout = nil
		if dismissBrowser { session?.cancel() }
		else if case .failure = result { session?.cancel() }
		session = nil
		window = nil
		callback.resume(with: result)
	}

	private func receiveReturn() async {
		struct Result: Decodable { let callback: URL? }
		while !Task.isCancelled, callback != nil {
			do {
				let data = try await AccountAPI.post("ios/result", ["key": returnKey])
				if let url = try JSONDecoder().decode(Result.self, from: data).callback {
					guard !Task.isCancelled else { return }
					finish(.success(url), dismissBrowser: true)
					return
				}
			} catch {
				// A suspended connection can resume while the browser is still open.
				// Leave the browser callback and the overall deadline intact.
				try? await Task.sleep(for: .seconds(2))
			}
			try? await Task.sleep(for: .seconds(1))
		}
	}

	private func authenticate(_ url: URL, handoff: Bool) async throws -> URL {
		guard let anchor = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
			.first(where: { $0.activationState == .foregroundActive })?.keyWindow else { throw LoginError.unavailable }
		window = anchor
		return try await withCheckedThrowingContinuation { continuation in
			callback = continuation
			let complete: ASWebAuthenticationSession.CompletionHandler = { [weak self] url, error in
				Task { @MainActor in
					if let url { self?.finish(.success(url)) }
					else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
						self?.finish(.failure(LoginError.cancelled))
					} else { self?.finish(.failure(LoginError.unavailable)) }
				}
			}
			let auth: ASWebAuthenticationSession
			if #available(iOS 17.4, *) {
				auth = ASWebAuthenticationSession(url: url, callback: .customScheme("ai.pizza.ios"), completionHandler: complete)
			} else {
				auth = ASWebAuthenticationSession(url: url, callbackURLScheme: "ai.pizza.ios", completionHandler: complete)
			}
			auth.presentationContextProvider = self
			session = auth
			timeout = Task { [weak self] in
				try? await Task.sleep(for: .seconds(300))
				if !Task.isCancelled { self?.finish(.failure(LoginError.timeout)) }
			}
			guard auth.start() else { finish(.failure(LoginError.unavailable)); return }
			if handoff { receiver = Task { [weak self] in await self?.receiveReturn() } }
		}
	}

	func authorize() async throws -> [String: String] {
		let data = try await AccountAPI.post("config", ["platform": "ios", "handoff": true])
		let config = try JSONDecoder().decode(Config.self, from: data)
		guard config.issuer == "https://clerk.pizza.hertzbeat.com" || AccountAPI.origin.host == "127.0.0.1",
			config.redirectUri == "https://pizza.hertzbeat.com/api/account/ios/callback",
			!config.clientId.isEmpty else { throw LoginError.invalid }
		try Task.checkCancellation()
		let handoff = config.handoff == true
		let state = handoff ? "i1-" + Data(SHA256.hash(data: Data(returnKey.utf8))).base64URL : returnKey
		let issuer = AccountAPI.origin.host == "127.0.0.1" ? AccountAPI.origin.absoluteString : config.issuer
		var url = URLComponents(string: issuer + "/oauth/authorize")
		url?.queryItems = [
			URLQueryItem(name: "client_id", value: config.clientId),
			URLQueryItem(name: "response_type", value: "code"),
			URLQueryItem(name: "scope", value: "openid profile"),
			URLQueryItem(name: "redirect_uri", value: config.redirectUri),
			URLQueryItem(name: "state", value: state),
			URLQueryItem(name: "code_challenge_method", value: "S256"),
			URLQueryItem(name: "code_challenge", value: Data(SHA256.hash(data: Data(verifier.utf8))).base64URL),
		]
		guard let target = url?.url else { throw LoginError.invalid }
		let result = try await authenticate(target, handoff: handoff)
		try Task.checkCancellation()
		guard let parts = URLComponents(url: result, resolvingAgainstBaseURL: false),
			parts.scheme == "ai.pizza.ios", parts.host == "oauth", parts.percentEncodedPath == "/callback",
			parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil,
			let items = parts.queryItems, items.count == 2,
			items.filter({ $0.name == "state" }).map(\.value) == [state] else { throw LoginError.invalid }
		if items.contains(where: { $0.name == "error" && $0.value == "access_denied" }) { throw LoginError.cancelled }
		guard let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty, code.utf8.count <= 4096
			else { throw LoginError.invalid }
		return ["code": code, "verifier": verifier, "redirectUri": config.redirectUri]
	}
}
