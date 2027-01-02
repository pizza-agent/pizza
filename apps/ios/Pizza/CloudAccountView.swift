import SwiftUI

enum PizzaLinks {
	static let privacy = URL(string: "https://pizza.hertzbeat.com/privacy/")!
	static let support = URL(string: "https://pizza.hertzbeat.com/support/")!
}

struct AppLanguageLink: View {
	var compact = false
	@State private var showInstructions = false

	var body: some View {
		Button { showInstructions = true } label: {
			if compact {
				Image(systemName: "globe")
					.frame(width: 44, height: 44)
					.accessibilityLabel("Change App Language")
			} else {
				HStack {
					Label("App Language", systemImage: "globe")
					Spacer()
					if let language = Bundle.main.preferredLocalizations.first {
						Text(Locale(identifier: language).localizedString(forIdentifier: language) ?? language)
							.foregroundStyle(.secondary)
					}
					Image(systemName: "arrow.up.right").font(.caption).foregroundStyle(.secondary)
				}
			}
		}
		.alert("App Language", isPresented: $showInstructions) {
			Button("Open Settings") {
				if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
			}
			Button("Cancel", role: .cancel) {}
		} message: {
			Text("In Settings, choose Pizza → Language. If Language is missing, add a second language in General → Language & Region.")
		}
		.accessibilityHint("Open iOS Settings to change the language for Pizza.")
		.accessibilityIdentifier("settings.language")
	}
}

struct AccountButton: View {
	@Environment(CloudClient.self) private var cloud
	@State private var presented = false
	var compact = false

	var body: some View {
		Button { presented = true } label: {
			HStack(spacing: 12) {
				AccountAvatar(size: compact ? 34 : 42)
				VStack(alignment: .leading, spacing: 1) {
					Text(verbatim: cloud.user?.displayName ?? "Pizza").font(.body.weight(.medium)).lineLimit(1)
					if cloud.isDemo { Text("Demo").font(.caption).foregroundStyle(.secondary) }
				}
				Spacer(minLength: 6)
				Image(systemName: "ellipsis").foregroundStyle(.secondary)
			}
			.frame(minHeight: 48).contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.accessibilityIdentifier("cloud.account")
		.sheet(isPresented: $presented) {
			CloudAccountView()
				.presentationDetents([.height(cloud.isDemo ? 600 : 545), .large])
				.presentationDragIndicator(.visible)
		}
	}
}

struct CloudAccountView: View {
	@Environment(CloudClient.self) private var cloud
	@EnvironmentObject private var notifications: ApprovalNotifications
	@Environment(\.dismiss) private var dismiss
	@State private var signOut = false
	@State private var showNotifications = false
	@State private var showUsage = false
	@AppStorage("followSystem") private var followSystem = true
	@AppStorage("darkMode") private var darkMode = false

	private enum Appearance: String, CaseIterable {
		case system, light, dark
		var text: LocalizedStringKey {
			switch self {
			case .system: "Follow System"
			case .light: "Light"
			case .dark: "Dark"
			}
		}
	}

	private var appearance: Binding<Appearance> {
		Binding(get: { followSystem ? .system : darkMode ? .dark : .light }, set: { mode in
			followSystem = mode == .system
			if !followSystem { darkMode = mode == .dark }
		})
	}

	var body: some View {
		NavigationStack {
			ScrollView {
				VStack(spacing: 14) {
					HStack {
						NavigationLink {
							ManageAccountView()
						} label: {
							HStack(spacing: 14) {
								AccountAvatar(size: 58)
								VStack(alignment: .leading, spacing: 3) {
									Text(verbatim: cloud.user?.displayName ?? "Pizza").font(.title2.bold()).lineLimit(1)
									Text("Manage account").font(.subheadline).foregroundStyle(.secondary)
								}
								Spacer()
								chevron
							}.contentShape(Rectangle())
						}.accessibilityIdentifier("account.manage")
						Button { dismiss() } label: {
							Image(systemName: "xmark").font(.subheadline.weight(.semibold))
								.frame(width: 30, height: 30).background(.primary.opacity(0.07), in: Circle())
								.frame(width: 44, height: 44)
						}.accessibilityLabel("Done")
					}.padding(.leading, 6).padding(.bottom, 5)
					VStack(spacing: 0) {
						if cloud.isDemo {
							if cloud.selected != nil {
								Toggle(isOn: Binding(get: { cloud.simulatingOffline }, set: { cloud.simulatingOffline = $0 })) {
									Label("Simulate Offline Mode", systemImage: "wifi.slash")
								}.frame(minHeight: 50)
								divider
							}
						} else {
							Button { showNotifications = true } label: {
								row("Approval notifications", "bell", notifications.enabled ? "On" : "Off")
							}.accessibilityIdentifier("cloud.notifications")
							.sheet(isPresented: $showNotifications) { NotificationSettings() }
							divider
						}
						Menu {
							Picker("Appearance", selection: appearance) {
								ForEach(Appearance.allCases, id: \.self) { choice in Text(choice.text).tag(choice) }
							}
						} label: { row("Appearance", "circle.lefthalf.filled", appearance.wrappedValue.text) }
						.accessibilityIdentifier("account.appearance")
						divider
						AppLanguageLink().frame(minHeight: 50)
					}.padding(.horizontal, 16).background(Color.paper, in: RoundedRectangle(cornerRadius: 16))
					VStack(spacing: 0) {
						if let report = cloud.usage {
							Button { showUsage = true } label: { row("Account usage", "chart.bar") }
								.accessibilityIdentifier("cloud.account.usage")
								.sheet(isPresented: $showUsage) { CloudUsageView(range: report.defaultRange) }
							divider
						}
						NavigationLink { PrivacySettings() } label: {
							row("Privacy & Data", "lock")
						}.accessibilityIdentifier("account.privacy")
						divider
						Link(destination: PizzaLinks.support) {
							row("Help & Support", "questionmark.circle", external: true)
						}
					}.padding(.horizontal, 16).background(Color.paper, in: RoundedRectangle(cornerRadius: 16))
					if cloud.usageSyncFailed {
						Text("Couldn’t sync usage. Pull down to refresh.").font(.footnote).foregroundStyle(.secondary)
					}
					if cloud.isDemo {
						Text("This demo uses sample data on this iPhone. It never connects to your computer or runs commands.")
							.font(.footnote).foregroundStyle(.secondary)
					}
					Button("Sign Out") { signOut = true }.frame(minHeight: 44)
						.disabled(cloud.signingIn)
						.confirmationDialog("Sign Out", isPresented: $signOut) {
							Button("Sign Out of This Account", role: .destructive) { cloud.logout() }
						} message: {
							Text("This clears your sign-in and drafts on this iPhone. Tasks on your computers will keep running.")
						}
				}
				.buttonStyle(.plain).tint(.primary)
				.labelStyle(.titleAndIcon)
				.padding(.horizontal, 18).padding(.top, 28).padding(.bottom, 16)
			}
			.background(Color.desk)
			.toolbar(.hidden, for: .navigationBar)
			.refreshable { await cloud.sync() }
			.task { await cloud.refreshUsageIfNeeded() }
		}
		.interactiveDismissDisabled(cloud.signingIn)
	}

	private var chevron: some View {
		Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
	}
	private var divider: some View { Divider().padding(.leading, 32) }

	private func row(_ title: LocalizedStringKey, _ icon: String, _ value: LocalizedStringKey? = nil, external: Bool = false) -> some View {
		HStack(spacing: 10) {
			Image(systemName: icon).frame(width: 22)
			Text(title)
			Spacer(minLength: 0)
			if let value { Text(value).font(.subheadline).foregroundStyle(.secondary) }
			if external { Image(systemName: "arrow.up.right").font(.caption.bold()).foregroundStyle(.tertiary) }
			else { chevron }
		}.frame(minHeight: 50).contentShape(Rectangle())
	}
}

private struct PrivacySettings: View {
	@Environment(CloudClient.self) private var cloud
	@State private var showSharing = false

	var body: some View {
		Form {
			Section {
				if !cloud.isDemo {
					Button { showSharing = true } label: {
						LabeledContent {
							Text(cloud.sharingAllowed ? String(localized: "Allowed") : String(localized: "Ask First"))
						} label: { Label("AI Task Sharing", systemImage: "hand.raised") }
					}
					.accessibilityIdentifier("account.sharing")
					.sheet(isPresented: $showSharing) { TaskSharing() }
				}
				Link(destination: PizzaLinks.privacy) { Label("Privacy Policy", systemImage: "lock.shield") }
			} footer: {
				if !cloud.isDemo {
					Text("This account can access computers with “Allow phone access” turned on. Turn it off on a computer to disconnect it.")
				}
			}
		}
		.navigationTitle("Privacy & Data").navigationBarTitleDisplayMode(.inline)
	}
}

private struct ManageAccountView: View {
	@Environment(CloudClient.self) private var cloud
	@State private var confirmDeletion = false
	@State private var editing = false
	@State private var name = ""
	@State private var saving = false
	@State private var failed = false

	var body: some View {
		Form {
			Section {
				VStack(spacing: 8) {
					AccountAvatar(size: 76)
					Text(verbatim: cloud.user?.displayName ?? "Pizza").font(.title3.bold())
					if let created = cloud.user?.createdAt {
						let date = Date(timeIntervalSince1970: Double(created) / 1000)
						Text("Joined Pizza \(date.formatted(.dateTime.year().month(.wide)))")
							.font(.footnote).foregroundStyle(.secondary)
					}
				}.frame(maxWidth: .infinity).listRowBackground(Color.clear)
			}
			Section {
				if editing {
					TextField("Display name", text: $name).accessibilityIdentifier("account.name")
					HStack {
						Button("Cancel") { editing = false }
						Spacer()
						Button("Save") {
							saving = true
							Task {
								defer { saving = false }
								do { try await cloud.rename(name); editing = false }
								catch { failed = true }
							}
						}.disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || name.utf16.count > 48)
					}.buttonStyle(.borderless)
					if failed { Text("Couldn’t save changes. Try again.").font(.footnote).foregroundStyle(.red) }
				} else {
					Button {
						name = cloud.user?.displayName ?? ""
						editing = true
						failed = false
					} label: {
						LabeledContent("Display name", value: cloud.user?.displayName ?? "")
					}.accessibilityIdentifier("account.edit")
				}
				let photo = cloud.photo == nil ? String(localized: "Initials") : String(localized: "Sign-in photo")
				LabeledContent("Avatar", value: photo)
					.accessibilityValue(photo)
					.accessibilityIdentifier("account.avatar")
			}.disabled(saving || cloud.signingIn)
			if !cloud.isDemo && !editing {
				Section {
					if cloud.signingIn {
						HStack {
							ProgressView()
							Text(cloud.deleting ? String(localized: "Deleting account…") : String(localized: "Verifying identity…"))
							Spacer()
							if !cloud.deleting { Button("Cancel") { cloud.cancelLogin() } }
						}
					} else {
						Button("Delete Account", role: .destructive) { confirmDeletion = true }
							.confirmationDialog("Permanently delete this Pizza account?", isPresented: $confirmDeletion, titleVisibility: .visible) {
								Button("Verify and Delete", role: .destructive) { cloud.deleteAccount() }
							} message: {
								Text("Check the account in your browser. Once you authorize, Pizza immediately deletes your account, cloud profile, usage data and notification registrations, and signs you out on all devices. This can’t be undone.")
							}
					}
					if let notice = cloud.notice { Text(notice).font(.footnote).foregroundStyle(.secondary) }
				} footer: {
					Text("Projects, conversations and settings on your computers will stay intact. If you used Sign in with Apple, you can also stop using Pizza in Settings → Apple Account → Sign in with Apple.")
				}
			}
		}
		.navigationTitle("Manage account").navigationBarTitleDisplayMode(.inline)
		.navigationBarBackButtonHidden(cloud.signingIn || saving)
		.interactiveDismissDisabled(saving || cloud.signingIn)
	}
}
