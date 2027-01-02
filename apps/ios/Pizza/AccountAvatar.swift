import CryptoKit
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

// Use only the photo returned by the account service. Keep the original file,
// metadata and third-party cookies out of the app's profile and Keychain.
enum ProfilePhoto {
	private static let limit = 256 * 1024

	private static func url(for user: PizzaUser) -> URL? {
		guard let raw = user.avatarUrl, raw.utf8.count <= 2048,
			var parts = URLComponents(string: raw), parts.scheme == "https",
			parts.user == nil, parts.password == nil, parts.port == nil else { return nil }
		switch parts.host {
		case "img.clerk.com":
			parts.queryItems = (parts.queryItems ?? []).filter { !["width", "height", "fit"].contains($0.name) } + [
				URLQueryItem(name: "width", value: "160"),
				URLQueryItem(name: "height", value: "160"), URLQueryItem(name: "fit", value: "crop")]
		case "avatars.githubusercontent.com":
			parts.queryItems = (parts.queryItems ?? []).filter { $0.name != "s" } + [URLQueryItem(name: "s", value: "160")]
		case "lh3.googleusercontent.com": break
		default: return nil
		}
		return parts.url
	}

	private static func file(_ user: PizzaUser) -> URL {
		let key = SHA256.hash(data: Data(user.id.utf8)).map { String(format: "%02x", $0) }.joined()
		return URL.cachesDirectory.appending(path: "pizza-avatar-" + key)
	}

	static func remove(_ user: PizzaUser) {
		try? FileManager.default.removeItem(at: file(user))
	}

	static func cached(_ user: PizzaUser) -> UIImage? {
		guard url(for: user) != nil, let data = try? Data(contentsOf: file(user)), data.count <= limit else { return nil }
		return UIImage(data: data)
	}

	static func refresh(_ user: PizzaUser) async throws -> UIImage? {
		guard let url = url(for: user) else { return nil }
		var request = URLRequest(url: url, timeoutInterval: 5)
		#if DEBUG && targetEnvironment(simulator)
		// A simulated GitHub identity must not contact a real user's image CDN.
		if AccountAPI.origin.host == "127.0.0.1" { request.url = AccountAPI.origin.appending(path: "fixture-avatar") }
		#endif
		request.httpShouldHandleCookies = false
		request.setValue("image/jpeg, image/png, image/webp", forHTTPHeaderField: "Accept")
		// No bearer header. The account transport also rejects HTTP redirects.
		let (stream, response) = try await AccountAPI.transport.bytes(for: request)
		guard let http = response as? HTTPURLResponse, http.statusCode == 200,
			["image/jpeg", "image/png", "image/webp"].contains(http.mimeType?.lowercased() ?? ""),
			response.expectedContentLength <= limit else { return nil }
		var data = Data()
		for try await byte in stream {
			guard data.count < limit else { return nil }
			data.append(byte)
		}
		let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
			kCGImageSourceThumbnailMaxPixelSize: 160, kCGImageSourceCreateThumbnailWithTransform: true]
		guard let source = CGImageSourceCreateWithData(data as CFData, nil),
			let type = CGImageSourceGetType(source) as String?,
			[UTType.jpeg, .png, .webP].contains(where: { $0.identifier == type }),
			let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
		return UIImage(cgImage: thumbnail)
	}

	static func save(_ image: UIImage, for user: PizzaUser) {
		try? image.jpegData(compressionQuality: 0.9)?.write(to: file(user), options: [.atomic, .completeFileProtection])
	}
}

struct AccountAvatar: View {
	@Environment(CloudClient.self) private var cloud
	let size: CGFloat
	private var photo: UIImage? { cloud.photo }

	private var initials: String {
		let words = (cloud.user?.displayName ?? "").split(whereSeparator: \.isWhitespace)
		let text = [words.first, words.count > 1 ? words.last : nil].compactMap { $0?.first }
		return String(text).uppercased()
	}

	var body: some View {
		ZStack {
			Color.primary.opacity(0.08)
			if let photo {
				Image(uiImage: photo).resizable().scaledToFill()
			} else if initials.isEmpty {
				Image(systemName: "person")
			} else {
				Text(verbatim: initials).font(.system(size: size * 0.38, weight: .semibold))
			}
		}
		.frame(width: size, height: size)
		.clipShape(Circle())
		.overlay(Circle().strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5))
		.accessibilityHidden(true)
	}
}
