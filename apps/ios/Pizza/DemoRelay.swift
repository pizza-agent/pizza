import Foundation
import Observation

enum DemoAccount: String, CaseIterable, Identifiable {
	case tom = "Tom"
	case lin = "Lin"

	var id: Self { self }
	var email: String { "\(rawValue.lowercased())@example.com" }
}

enum Computer: String, CaseIterable, Identifiable {
	case laptop = "MacBook Pro"
	case mini = "Mac mini"
	case office = "Studio PC"
	case studio = "Mac Studio"

	var id: Self { self }
	var system: String { self == .office ? "Windows" : "macOS" }
	var icon: String {
		switch self {
		case .laptop: "laptopcomputer"
		case .mini: "macmini"
		case .office: "desktopcomputer"
		case .studio: "macstudio"
		}
	}
}

// In-memory stand-in for the account directory. The phone never selects by display name.
@MainActor @Observable
final class DemoRelay {
	private(set) var account: DemoAccount?
	private(set) var connection: DeviceConnection?
	private var registered: [DemoStore] = [
		DemoStore(owner: .tom, computer: .laptop),
		DemoStore(owner: .tom, computer: .mini),
		DemoStore(owner: .tom, computer: .office, offline: true),
	]

	var devices: [DemoStore] { registered.filter { $0.owner == account } }

	func signIn(_ user: DemoAccount) {
		signOut()
		account = user
	}

	func signOut() {
		connection?.close()
		connection = nil
		for device in devices { device.drafts.removeAll() }
		account = nil
	}

	// This action belongs to the simulated computer. A real phone only discovers it.
	func desktopSignIn(as user: DemoAccount, computer: Computer) {
		guard registered.allSatisfy({ $0.computer != computer || $0.owner != user }) else { return }
		registered.append(DemoStore(owner: user, computer: computer))
	}

	func select(_ device: DemoStore) {
		guard devices.contains(where: { $0 === device }), connection?.device !== device else { return }
		connection?.close()
		connection = DeviceConnection(device)
	}
}

// Every selection has its own lifetime, even when switching A → B → A.
// A stale view can never retarget its command to the current computer.
@MainActor @Observable
final class DeviceConnection {
	let id = UUID()
	let device: DemoStore
	private var active = true

	fileprivate init(_ device: DemoStore) { self.device = device }
	fileprivate func close() { active = false }

	var canSend: Bool { active && !device.offline }

	func send(_ sessionID: UUID) {
		guard canSend, let session = device.session(sessionID) else { return }
		device.send(in: session)
	}

	func stop(_ sessionID: UUID) {
		guard canSend, let session = device.session(sessionID) else { return }
		device.stop(session)
	}

	func resolve(_ intentID: UUID, allow: Bool) {
		guard canSend, let event = device.pending.first(where: { $0.id == intentID }) else { return }
		device.resolve(event, allow: allow)
	}

	func fork(_ sessionID: UUID, at eventID: UUID) -> UUID? {
		guard canSend, let session = device.session(sessionID),
			let event = device.transcript(session).first(where: { $0.id == eventID }) else { return nil }
		return device.fork(session, at: event)?.id
	}
}
