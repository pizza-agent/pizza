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

struct CloudAccountView: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State private var signOut = false
	@State private var confirmDeletion = false
	@State private var showSharing = false

	var body: some View {
		NavigationStack {
			Form {
				Section {
					Label(cloud.user?.displayName ?? "Pizza", systemImage: "person.crop.circle")
						.font(.headline)
				} footer: {
					Text("This account can access computers with “Allow phone access” turned on. Turn it off on a computer to disconnect it.")
				}
				Section {
					Button { showSharing = true } label: {
						LabeledContent {
							Text(cloud.sharingAllowed ? String(localized: "Allowed") : String(localized: "Ask First"))
						} label: {
							Label("AI Task Sharing", systemImage: "hand.raised")
						}
					}
					.accessibilityIdentifier("account.sharing")
					.sheet(isPresented: $showSharing) { TaskSharing() }
					AppLanguageLink()
					Link(destination: PizzaLinks.privacy) { Label("Privacy Policy", systemImage: "hand.raised") }
					Link(destination: PizzaLinks.support) { Label("Help", systemImage: "questionmark.circle") }
				}
				Section {
					Button("Sign Out") { signOut = true }
						.disabled(cloud.signingIn)
						.confirmationDialog("Sign Out", isPresented: $signOut) {
							Button("Sign Out of This Account", role: .destructive) { cloud.logout() }
						} message: { Text("This clears your sign-in and drafts on this iPhone. Tasks on your computers will keep running.") }
				}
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
			.navigationTitle("Account & Privacy")
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .confirmationAction) {
					Button("Done") { dismiss() }.disabled(cloud.signingIn)
				}
			}
			.interactiveDismissDisabled(cloud.signingIn)
		}
	}
}
