import Foundation
import Observation
import UIKit

struct CloudComputer: Decodable, Identifiable, Equatable {
	let id: String
	let name: String
	let system: String
	let source: String?
}

struct CloudWorkspace: Decodable, Identifiable, Equatable {
	let id: String
	let name: String
	let pending: Int?
	var running: Int?
}

struct CloudThread: Decodable, Identifiable {
	let id: String
	let title: String
	let running: Bool
	let pending: Int
	var workspaceId: String?
	var label: String { title.isEmpty ? String(localized: "Conversation · \(String(id.suffix(6)))") : title }
}

struct CloudApproval: Decodable, Identifiable, Equatable {
	let id: String
	let tool: String
	let risk: String
	let category: String
	let detail: String
	let desktopOnly: Bool

	var action: String {
		switch category {
		case "file_write": String(localized: "Write file")
		case "file_delete": String(localized: "Delete file")
		case "file_read": String(localized: "Read file")
		case "network": String(localized: "Network access")
		case "shell_safe", "shell_moderate", "shell_dangerous": String(localized: "Run command")
		default: String(localized: "Use tool")
		}
	}
}

struct CloudChat: Decodable {
	let sessions: [CloudThread]?
	let approvals: [CloudApproval]?
	struct Message: Decodable {
		let role: String
		let text: String
		var id: String?
		var at: Int64?
	}
	let messages: [Message]
	let sessionId: String
	let running: Bool
	let turnId: String?
	var activity: [CloudActivity]?
}

private struct RelayFrame: Decodable {
	let type: String
	let devices: [CloudComputer]?
	let approval: ApprovalRoute?
	let items: [CloudWorkspace]?
	let overview: [CloudActivity]?
	let live: [CloudThread]?
	let mainPending: Int?
	let control: Bool?
	let workspaceId: String?
	let deviceId: String?
	let subscription: String?
	let error: String?
	let id: String?
}

@MainActor @Observable
final class CloudClient {
	private(set) var user: PizzaUser?
	private(set) var photo: UIImage?

	func refreshPhoto() async {
		guard let user, !isDemo else { return }
		photo = ProfilePhoto.cached(user)
		if let fresh = try? await ProfilePhoto.refresh(user), !Task.isCancelled, self.user == user {
			ProfilePhoto.save(fresh, for: user)
			photo = fresh
		}
	}

	private var profileRevision = 0
	private var syncingToken: String?
	private var usageUpdatedAt = Date.distantPast
	private(set) var usage: UsageReport?
	private(set) var usageSyncFailed = false
	private(set) var signingIn = false
	private(set) var deleting = false
	private(set) var deletedAccount = false
	private(set) var exchanging = false
	var notice: String?
	private var credentials: PizzaSession?
	private var attempt: PizzaLogin?
	private var loginTask: Task<Void, Never>?

	private(set) var online = false
	private(set) var computers: [CloudComputer] = []
	private(set) var selected: CloudComputer?
	private(set) var chat: CloudChat?
	private(set) var workspaces: [CloudWorkspace] = []
	private(set) var workspace: CloudWorkspace?
	private(set) var mainPending = 0
	private(set) var overview: [CloudActivity] = []
	private(set) var live: [CloudThread]?
	private(set) var recentChats: [String: CloudChat] = [:]
	private var demo: DemoRelay?
	var isDemo: Bool { demo != nil }
	private var autoJoin = false
	private var refreshingChat = false
	var presentingComputers = false
	var pendingVisit: CloudThread?
	private var visitID: String?
	private var visitReview = false

	func tryDemo(_ account: DemoAccount) {
		guard credentials == nil, !signingIn else { return }
		let relay = DemoRelay(account)
		demo = relay
		usage = account == .tom ? DemoRelay.sampleUsage() : nil
		user = PizzaUser(id: "demo-" + account.rawValue, displayName: account.rawValue)
		online = true
		notice = nil
		computers = relay.computers
		autoJoin = true
		joinIfPossible()
	}

	func addSampleComputer() {
		guard let demo else { return }
		demo.addComputer()
		computers = demo.computers
		joinIfPossible()
	}

	func offline(_ device: CloudComputer) -> Bool { demo?.offline(device) ?? false }

	var simulatingOffline: Bool {
		get { demo?.current?.offline == true }
		set {
			guard let demo, let device = demo.current else { return }
			device.offline = newValue
			online = !newValue
			if newValue { review = nil }
		}
	}

	private func sampleSnapshot() {
		guard let demo, let selected else { return }
		demo.choose(selected)
		online = demo.current?.offline == false
		supportsWorkspaces = true
		workspaces = demo.projects
		overview = demo.overview
		for scope in [nil] + workspaces.map({ Optional($0.id) }) where scope != workspace?.id {
			cache(demo.snapshot(scope), scope: scope)
		}
		apply(demo.snapshot(workspace?.id))
	}

	private func apply(_ snapshot: CloudChat) {
		handled.formIntersection(snapshot.approvals?.map(\.id) ?? [])
		chat = snapshot
		cache(snapshot, scope: workspace?.id)
		if let destination, snapshot.sessionId != destination.from,
		   destination.to == nil || destination.to == snapshot.sessionId {
			clearPending()
		}
		if visitID != nil || visitReview { resolveVisit() }
	}

	private func cache(_ snapshot: CloudChat, scope: String?) {
		// Keep the directory lightweight. Never cache another workspace's messages or commands.
		let key = scope ?? "main"
		recentChats[key] = CloudChat(sessions: snapshot.sessions, approvals: nil, messages: [],
			sessionId: snapshot.sessionId, running: snapshot.running, turnId: nil, activity: snapshot.activity)
	}

	// Explicit navigation only. A metadata row cannot activate a stale desktop thread.
	func visit(_ project: CloudWorkspace?, session id: String? = nil, reviewPending: Bool = false) {
		guard let selected, !waiting else { return }
		cancelTarget()
		cancelVisit()
		if workspace?.id != project?.id || unavailable { select(selected, workspace: project) }
		visitID = id
		visitReview = reviewPending
		resolveVisit()
	}

	func cancelVisit() {
		visitID = nil
		visitReview = false
		pendingVisit = nil
	}

	func confirmVisit() {
		guard let item = pendingVisit, item.id == visitID else { return }
		pendingVisit = nil
		activate(item)
	}

	private func resolveVisit() {
		guard connected, let chat, !waiting else { return }
		if let id = visitID, id != chat.sessionId {
			guard let session = chat.sessions?.first(where: { $0.id == id }) else {
				cancelVisit()
				notice = String(localized: "This conversation is no longer available.")
				return
			}
			pendingVisit = session
			return
		}
		if visitReview, let item = approvals.first {
			review = item
		} else if visitReview, visitID == nil, let thread = chat.sessions?.first(where: { $0.pending > 0 }) {
			visitID = thread.id
			pendingVisit = thread
			return
		}
		cancelVisit()
	}
	private(set) var supportsWorkspaces = false
	private(set) var unavailable = false
	private(set) var handled = Set<String>()
	var approvals: [CloudApproval] { (chat?.approvals ?? []).filter { !handled.contains($0.id) } }
	var workspaceName: String { workspace?.name ?? String(localized: "Main Assistant") }
	var thread: CloudThread? { chat?.sessions?.first { $0.id == chat?.sessionId } }
	private(set) var waiting = false
	private var socket: URLSessionWebSocketTask?
	private var reader: Task<Void, Never>?
	private var heartbeat: Task<Void, Never>?
	private var awaitingHeartbeat = false
	private var retry: Task<Void, Never>?
	private var subscription = ""
	private var drafts: [String: String] = [:]
	private var pending: (id: String, key: String?, text: String?, intent: String?)?
	// A successful command can arrive before the next workspace snapshot.
	// Never bind a new conversation's editor to the previous session.
	private var destination: (from: String, to: String?)?
	var changingSession: Bool { destination != nil }
	private var timeout: Task<Void, Never>?

	private(set) var alert: ApprovalRoute?
	private var seenAlerts = [ApprovalRoute]()
	private var dismissAlert: Task<Void, Never>?
	private var target: ApprovalRoute?
	private(set) var requestedThread: CloudThread?
	private var switchingThread = false
	var review: CloudApproval?
	var navigation = UUID()

	func registerPush(_ deviceToken: String?, environment: String) async throws -> Bool {
		guard let session = credentials else { throw LoginError.expired }
		var input: [String: Any] = ["enabled": deviceToken != nil, "environment": environment]
		input["token"] = deviceToken
		// SpringBoard can resolve APNs localization keys in the system language even
		// when the user has set a different language for Pizza.
		if deviceToken != nil {
			input["alertLanguage"] = Bundle.main.preferredLocalizations.first == "zh-Hans" ? "zh-Hans" : "en"
		}
		let data = try await AccountAPI.post("push", input, token: session.token)
		struct Result: Decodable { let enabled: Bool }
		return try JSONDecoder().decode(Result.self, from: data).enabled
	}

	func showAlert(_ route: ApprovalRoute) {
		guard user != nil, !seenAlerts.contains(route), computers.contains(where: { $0.source == route.source }) else { return }
		seenAlerts.append(route)
		if seenAlerts.count > 128 { seenAlerts.removeFirst() }
		alert = route
		dismissAlert?.cancel()
		dismissAlert = Task {
			try? await Task.sleep(for: .seconds(10))
			if !Task.isCancelled { alert = nil }
		}
	}

	func dismissBanner() {
		dismissAlert?.cancel()
		alert = nil
	}

	func openApproval(_ route: ApprovalRoute) {
		guard user != nil, !isDemo else { return }
		guard !waiting else { notice = String(localized: "Wait for the current action to finish before reviewing this request."); return }
		dismissBanner()
		review = nil
		requestedThread = nil
		switchingThread = false
		target = route
		presentingComputers = false
		autoJoin = false
		cancelVisit()
		navigation = UUID()
		if online { locateApproval() }
		else { open() }
	}

	// The relay assigns a new connection ID on every reconnect. Only the
	// authenticated desktop login is stable. Never infer identity from a name.
	private func computer(for source: String) -> CloudComputer? {
		guard !source.isEmpty else { return nil }
		let matches = computers.filter { $0.source == source }
		return matches.count == 1 ? matches.first : nil
	}

	private func locateApproval() {
		guard let route = target else { return }
		guard let device = computer(for: route.source) else {
			cancelTarget()
			notice = String(localized: "Can’t find the computer that requested approval. Check its connection and your account.")
			return
		}
		// First select Main for an authenticated, current workspace directory.
		// A notification by itself cannot open a path or issue an RPC.
		select(device, locating: true)
	}

	func cancelTarget() {
		target = nil
		requestedThread = nil
		switchingThread = false
	}

	func switchForReview() {
		guard let thread = requestedThread, thread.id == target?.sessionId, !waiting else { return }
		requestedThread = nil
		switchingThread = true
		activate(thread)
	}

	private func resolveTarget() {
		guard let route = target, let device = selected, device.source == route.source, connected, supportsWorkspaces else { return }
		if let id = route.workspaceId, workspace == nil {
			guard let project = workspaces.first(where: { $0.id == id }) else {
				cancelTarget()
				notice = String(localized: "This workspace is no longer available.")
				return
			}
			select(device, workspace: project, locating: true)
			return
		}
		guard route.workspaceId == workspace?.id, let chat else { return }
		if chat.sessionId != route.sessionId {
			if switchingThread { return }
			if let thread = chat.sessions?.first(where: { $0.id == route.sessionId && $0.pending > 0 }) {
				requestedThread = thread
				return
			}
		} else if chat.running, let item = approvals.first(where: { $0.id == route.intentId }) {
			cancelTarget()
			review = item
			return
		}
		cancelTarget()
		notice = String(localized: "This request has already been handled or has expired.")
	}

	// A desktop login has a stable source across WebSocket reconnects. Bind
	// edits to the original thread, including late callbacks from the keyboard.
	var draftKey: String? {
		guard let selected, let chat else { return nil }
		return [selected.source ?? selected.id, workspace?.id ?? "main", chat.sessionId].joined(separator: "/")
	}
	func draft(for key: String) -> String { drafts[key] ?? "" }
	func editDraft(_ text: String, for key: String) {
		guard key == draftKey else { return }
		drafts[key] = text.isEmpty ? nil : text
	}
	var sendingPrompt: Bool { pending?.key != nil }
	private var deviceOnline: Bool { online && selected.map { computers.contains($0) } == true }
	var connected: Bool { deviceOnline && !refreshingChat }

	func restore() {
		guard credentials == nil, !signingIn else { return }
		do {
			guard let saved = try AccountAPI.read() else { return }
			if saved.expired {
				ProfilePhoto.remove(saved.user)
				try AccountAPI.save(nil)
				return
			}
			activate(saved)
		} catch { notice = LoginError.storage.localizedDescription }
	}

	func login() {
		guard credentials == nil else { return }
		deletedAccount = false
		authorize()
	}

	func deleteAccount() {
		guard let session = credentials, !session.expired else { logout(expired: true); return }
		authorize(deletingSession: session)
	}

	private func authorize(deletingSession: PizzaSession? = nil) {
		guard !signingIn else { return }
		notice = nil
		signingIn = true
		loginTask = Task {
			defer {
				signingIn = false
				deleting = false
				attempt = nil
				exchanging = false
				loginTask = nil
			}
			do {
				let login = PizzaLogin()
				attempt = login
				let proof = try await login.authorize()
				try Task.checkCancellation()
				guard credentials?.token == deletingSession?.token else { return }
				attempt = nil
				if let current = deletingSession {
					// Once submitted, deletion can't be cancelled. Disconnect before
					// the Worker revokes this socket so we can report the HTTP result.
					deleting = true
					disconnect()
					let data = try await AccountAPI.post("delete", proof, token: current.token)
					guard try JSONDecoder().decode([String: Bool].self, from: data)["ok"] == true else {
						throw LoginError.unavailable
					}
					if credentials?.token == current.token { logout(deleted: true) }
					return
				}
				exchanging = true
				let data = try await AccountAPI.post("exchange", proof)
				var session = try JSONDecoder().decode(PizzaSession.self, from: data)
				session.taskSharingVersion = nil
				session.lastComputerSource = nil
				guard !Task.isCancelled else {
					_ = try? await AccountAPI.post("logout", [:], token: session.token)
					return
				}
				do { try AccountAPI.save(session) }
				catch {
					_ = try? await AccountAPI.post("logout", [:], token: session.token)
					throw error
				}
				activate(session)
			} catch LoginError.expired {
				if !Task.isCancelled, credentials?.token == deletingSession?.token { logout(expired: true) }
			} catch {
				guard !Task.isCancelled, credentials?.token == deletingSession?.token else { return }
				let reason = error as? LoginError ?? .unavailable
				notice = (exchanging && reason == .unavailable ? LoginError.exchange : reason).localizedDescription
				if deleting { deleting = false; open() }
			}
		}
	}

	func cancelLogin() {
		guard !deleting else { return }
		loginTask?.cancel()
		attempt?.cancel()
	}

	private func activate(_ session: PizzaSession) {
		guard !isDemo else { return }
		credentials = session
		user = session.user
		autoJoin = true
		open()
	}

	func logout(expired: Bool = false, deleted: Bool = false) {
		cancelLogin()
		let sample = isDemo
		demo = nil
		live = nil
		overview = []
		recentChats = [:]
		mainPending = 0
		autoJoin = false
		refreshingChat = false
		presentingComputers = false
		cancelVisit()
		let token = credentials?.token
		disconnect()
		credentials = nil
		cancelTarget()
		dismissBanner()
		seenAlerts.removeAll()
		review = nil
		if let user, !sample { ProfilePhoto.remove(user) }
		photo = nil
		user = nil
		profileRevision = 0
		usage = nil
		usageUpdatedAt = .distantPast
		usageSyncFailed = false
		syncingToken = nil
		selected = nil
		workspace = nil
		supportsWorkspaces = false
		workspaces = []
		handled.removeAll()
		computers = []
		drafts.removeAll()
		chat = nil
		deletedAccount = deleted
		notice = deleted ? String(localized: "Your Pizza account was deleted. All devices have been signed out.") : expired ? LoginError.expired.localizedDescription : nil
		if sample { return }
		do { try AccountAPI.save(nil) } catch { notice = LoginError.storage.localizedDescription }
		if !expired, !deleted, let token {
			Task {
				do { _ = try await AccountAPI.post("logout", [:], token: token) }
				catch {
					if credentials == nil { notice = String(localized: "Signed out on this iPhone. The cloud session couldn’t be revoked and will expire automatically.") }
				}
			}
		}
	}

	private func applyProfile(_ profile: PizzaUser, revision: Int) {
		guard revision >= profileRevision, profile.id == user?.id else { return }
		profileRevision = revision
		guard user != profile, var session = credentials else { return }
		if let previous = user, previous.avatarUrl != profile.avatarUrl {
			photo = nil
			ProfilePhoto.remove(previous)
		}
		user = profile
		session.user = profile
		credentials = session
		try? AccountAPI.save(session)
	}

	func rename(_ name: String) async throws {
		let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !name.isEmpty, name.utf16.count <= 48 else { throw LoginError.invalid }
		if isDemo { user?.displayName = name; return }
		guard let token = credentials?.token else { throw LoginError.expired }
		struct Result: Decodable { let user: PizzaUser; let revision: Int }
		do {
			let data = try await AccountAPI.post("rename", ["displayName": name], token: token)
			let result = try JSONDecoder().decode(Result.self, from: data)
			guard token == credentials?.token, result.user.id == user?.id else { throw LoginError.different }
			applyProfile(result.user, revision: result.revision)
		} catch LoginError.expired {
			if token == credentials?.token { logout(expired: true) }
			throw LoginError.expired
		}
	}

	func refreshUsageIfNeeded() async {
		guard Date.now.timeIntervalSince(usageUpdatedAt) >= 30 else { return }
		await sync()
	}

	func sync() async {
		guard !deleting, let token = credentials?.token, syncingToken != token else { return }
		syncingToken = token
		defer { if syncingToken == token { syncingToken = nil } }
		do {
			let data = try await AccountAPI.post("sync", ["events": [], "slots": true, "summary": true], token: token)
			let updated = try JSONDecoder().decode(CloudProfile.self, from: data)
			guard credentials?.token == token, updated.user.id == user?.id,
				updated.revision >= profileRevision else { return }
			usage = UsageReport(rows: updated.usage.rows)
			usageUpdatedAt = .now
			usageSyncFailed = false
			applyProfile(updated.user, revision: updated.revision)
		} catch LoginError.expired {
			if credentials?.token == token { logout(expired: true) }
		} catch {
			if credentials?.token == token && !Task.isCancelled { usageSyncFailed = true }
		}
	}

	func open() {
		guard !deleting, let session = credentials, socket == nil else { return }
		if session.expired { logout(expired: true); return }
		retry?.cancel()
		var parts = URLComponents(url: AccountAPI.origin.appending(path: "api/account/relay/phone"), resolvingAgainstBaseURL: false)!
		parts.scheme = parts.scheme == "https" ? "wss" : "ws"
		var request = URLRequest(url: parts.url!)
		request.setValue("Bearer \(session.token)", forHTTPHeaderField: "Authorization")
		let task = AccountAPI.transport.webSocketTask(with: request)
		task.maximumMessageSize = 512 * 1024
		socket = task
		awaitingHeartbeat = false
		task.resume()
		write(["type": "ping"])
		reader = Task {
			do {
				while !Task.isCancelled {
					let packet = try await task.receive()
					guard socket === task else { return }
					awaitingHeartbeat = false
					if case .string(let text) = packet { try receive(Data(text.utf8)) }
				}
			} catch {
				guard socket === task else { return }
				if task.closeCode.rawValue == 4001 || (task.response as? HTTPURLResponse)?.statusCode == 401 {
					logout(expired: true)
				} else {
					disconnected(task)
				}
			}
		}
		heartbeat = Task {
			while !Task.isCancelled {
				try? await Task.sleep(for: .seconds(25))
				guard socket === task, !Task.isCancelled else { return }
				if session.expired { logout(expired: true); return }
				if awaitingHeartbeat { disconnected(task); return }
				awaitingHeartbeat = true
				write(["type": "ping"])
			}
		}
		Task { await sync() }
	}

	func disconnect() {
		guard !isDemo else { return }
		socket?.cancel(with: .goingAway, reason: nil)
		socket = nil
		online = false
		reader?.cancel()
		heartbeat?.cancel()
		retry?.cancel()
		clearPending()
	}

	private func disconnected(_ task: URLSessionWebSocketTask) {
		guard socket === task else { return }
		disconnect()
		retry = Task {
			try? await Task.sleep(for: .seconds(15))
			if !Task.isCancelled { open() }
		}
	}

	func refresh() async {
		if isDemo { sampleSnapshot(); return }
		if online { write(["type": "list"]) }
		else { disconnect(); open() }
		await sync()
	}

	// Only an explicit choice (or an unambiguous first connection) becomes
	// the default. Push routes and transient WebSocket IDs must never replace it.
	private func joinIfPossible() {
		guard autoJoin, selected == nil, target == nil else { return }
		let available = computers.filter { !offline($0) }
		guard !available.isEmpty else { return }
		autoJoin = false
		if let source = credentials?.lastComputerSource {
			if let device = computer(for: source) { select(device) }
			else { notice = String(localized: "Your last computer is unavailable. Choose a computer to continue.") }
		} else if available.count == 1 {
			chooseComputer(available[0])
		}
	}

	func chooseComputer(_ device: CloudComputer?) {
		guard !waiting, device.map({ computers.contains($0) }) ?? true else { return }
		autoJoin = false
		select(device)
		guard let device, var session = credentials, session.lastComputerSource != device.source else { return }
		session.lastComputerSource = device.source
		credentials = session
		try? AccountAPI.save(session)
	}

	func select(_ device: CloudComputer?, workspace project: CloudWorkspace? = nil, locating: Bool = false, resuming: Bool = false) {
		if !locating { cancelTarget() }
		cancelVisit()
		review = nil
		clearPending()
		if selected?.id != device?.id {
			live = nil
			overview = []
			recentChats = [:]
			workspaces = []
			mainPending = 0
			supportsWorkspaces = false
		}
		selected = device
		workspace = project
		unavailable = false
		handled.removeAll()
		subscription = UUID().uuidString
		// Keep the transcript and reading position across a reconnect to the
		// same desktop, but require a fresh snapshot before any action.
		refreshingChat = resuming && chat != nil
		if !refreshingChat { chat = nil }
		notice = nil
		if let demo {
			if device == nil { demo.leave(); online = true }
			else { sampleSnapshot() }
			return
		}
		if let device {
			var frame = ["type": "select", "deviceId": device.id, "subscription": subscription]
			frame["workspaceId"] = project?.id
			write(frame)
		} else {
			write(["type": "leave"])
		}
	}

	private func receive(_ data: Data) throws {
		let frame = try JSONDecoder().decode(RelayFrame.self, from: data)
		if frame.type == "expired" { logout(expired: true); return }
		if frame.type == "approval", let route = frame.approval {
			showAlert(route)
			return
		}
		if frame.type == "devices" {
			let wasConnected = deviceOnline
			computers = frame.devices ?? []
			online = true
			if !connected { clearPending() }
			if target != nil && (!wasConnected || !deviceOnline) { locateApproval() }
			else if selected == nil { joinIfPossible() }
			else if !wasConnected && deviceOnline { select(selected, workspace: workspace, resuming: true) }
			else if !deviceOnline, let source = selected?.source, let replacement = computer(for: source) {
				// Subscribe afresh and wait for the current snapshot. Pending
				// commands, including decisions, are never replayed.
				select(replacement, workspace: workspace, resuming: true)
			}
			return
		}
		guard let selected, frame.deviceId == selected.id, frame.subscription == subscription else { return }
		if frame.type == "workspaces" {
			mainPending = frame.mainPending ?? 0
			supportsWorkspaces = frame.control == true
			workspaces = frame.items ?? []
			overview = frame.overview ?? []
			live = frame.live
			let known = Set(workspaces.map(\.id) + ["main"])
			recentChats = recentChats.filter { known.contains($0.key) }
			if let workspace {
				if let updated = workspaces.first(where: { $0.id == workspace.id }) {
					self.workspace = updated
				} else {
					select(selected)
					notice = String(localized: "This workspace is no longer available. You’re back in Main Assistant.")
				}
			}
		} else if frame.type == "snapshot" || frame.type == "unavailable" {
			guard workspace?.id == frame.workspaceId else { return }
			refreshingChat = false
			unavailable = frame.type == "unavailable"
			if unavailable { chat = nil; clearPending(); cancelVisit(); cancelTarget(); return }
			let next = try JSONDecoder().decode(CloudChat.self, from: data)
			apply(next)
		} else if frame.type == "result" {
			if let error = frame.error, frame.id == pending?.id {
				cancelVisit()
				if switchingThread { cancelTarget() }
				notice = switch error {
				case "busy": String(localized: "This computer is busy with another task.")
				case "invalid": String(localized: "Send a text message. Slash commands aren’t available on iPhone.")
				case "stale": String(localized: "The conversation or approval has changed. Check the latest status on your computer.")
				default: String(localized: "The request failed. Check Pizza on your computer.")
				}
			}
			if let pending, frame.id == pending.id {
				if frame.error == nil {
					if changingSession { return }
					if let key = pending.key, drafts[key] == pending.text { drafts[key] = nil }
					if let intent = pending.intent { handled.insert(intent) }
				}
				clearPending()
				if visitID == chat?.sessionId { resolveVisit() }
			}
		}
		if frame.type == "snapshot" || frame.type == "workspaces" { resolveTarget() }
	}

	var sharingAllowed: Bool { isDemo || credentials?.taskSharingVersion == 1 }

	func setSharing(_ enabled: Bool) -> Bool {
		guard var session = credentials, !session.expired else { return false }
		session.taskSharingVersion = enabled ? 1 : nil
		do { try AccountAPI.save(session) } catch { return false }
		credentials = session
		return true
	}

	func submitDraft(_ key: String) {
		guard sharingAllowed, draftKey == key, approvals.isEmpty, chat?.running == false, connected, !waiting else { return }
		let draft = MessageDraft(text: draft(for: key))
		guard draft.valid else { return }
		send(["type": "prompt", "text": draft.text])
	}

	func stopTask(_ turn: String, for key: String) {
		guard draftKey == key, chat?.running == true, chat?.turnId == turn else { return }
		send(["type": "stop", "turnId": turn])
	}

	func decide(_ approval: CloudApproval, allow: Bool) {
		guard supportsWorkspaces, let turn = chat?.turnId, chat?.running == true,
			approvals.contains(approval), !allow || (sharingAllowed && !approval.desktopOnly) else { return }
		send(["type": "decision", "intentId": approval.id, "turnId": turn, "decision": allow ? "allow" : "deny"])
	}

	func activate(_ thread: CloudThread?) {
		guard supportsWorkspaces else { return }
		if let thread {
			guard chat?.sessions?.contains(where: { $0.id == thread.id }) == true else { return }
			send(["type": "activate", "targetId": thread.id])
		} else {
			send(["type": "create"])
		}
	}

	func fork(_ eventID: String) {
		guard chat?.running == false, chat?.messages.contains(where: { $0.role == "user" && $0.id == eventID }) == true else { return }
		send(["type": "fork", "eventId": eventID])
	}

	private func send(_ fields: [String: String]) {
		guard connected, let selected, let chat, !waiting else { return }
		if let demo {
			let key = draftKey
			if demo.perform(fields, in: chat), fields["type"] == "prompt", let key { drafts[key] = nil }
			sampleSnapshot()
			return
		}
		let id = UUID().uuidString
		var frame = fields
		frame["id"] = id
		frame["deviceId"] = selected.id
		frame["sessionId"] = chat.sessionId
		frame["workspaceId"] = workspace?.id
		frame["subscription"] = subscription
		if let action = fields["type"], ["create", "fork", "activate"].contains(action) {
			destination = (chat.sessionId, fields["targetId"])
		}
		let prompt = fields["type"] == "prompt"
		pending = (id, prompt ? draftKey : nil, fields["text"], fields["intentId"])
		notice = nil
		waiting = true
		timeout = Task {
			try? await Task.sleep(for: .seconds(15))
			guard pending?.id == id else { return }
			clearPending()
			cancelVisit()
			if switchingThread { cancelTarget() }
			notice = String(localized: "No reply from your computer yet. Check the conversation before sending again. Pizza won’t retry automatically.")
		}
		write(frame)
	}

	private func clearPending() {
		timeout?.cancel()
		pending = nil
		destination = nil
		waiting = false
	}

	private func write(_ frame: [String: String]) {
		guard let task = socket, let data = try? JSONEncoder().encode(frame) else { return }
		Task {
			guard task === socket else { return }
			do { try await task.send(.string(String(decoding: data, as: UTF8.self))) }
			catch { disconnected(task) }
		}
	}
}
