import SwiftUI

struct TaskSharing: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State private var failed = false
	var onSend: (() -> Void)? = nil

	var body: some View {
		NavigationStack {
			ScrollView {
				VStack(alignment: .leading, spacing: 24) {
					Image(systemName: "hand.raised.fill").font(.largeTitle).foregroundStyle(Color.brand)
					Text("Sharing tasks with AI").font(.largeTitle.bold())
					row("laptopcomputer", "Your computers",
						"Cloudflare relays messages and decisions to the computer you select. The connection is encrypted, but the relay can read the data.")
					row("sparkles", "AI and tool providers",
						"Your computer may share prompts, code, file excerpts and tool results with the third-party AI and tool providers configured in Pizza Desktop. Check those providers before sharing personal data.")
					row("person.crop.circle", "Your choice",
						"This applies to all your computers for this sign-in on this iPhone. You can withdraw permission in Account & Privacy. This won’t stop tasks already running.")
					Link("Privacy Policy", destination: PizzaLinks.privacy)
					if failed { Text(LoginError.storage.localizedDescription).foregroundStyle(.red) }
				}
				.frame(maxWidth: .infinity, alignment: .leading).padding(24)
			}
			.safeAreaInset(edge: .bottom) {
				VStack(spacing: 4) {
					Button {
						let granting = !cloud.sharingAllowed
						guard cloud.setSharing(granting) else { failed = true; return }
						dismiss()
						if granting { onSend?() }
					} label: {
						if cloud.sharingAllowed { Text("Withdraw Permission") }
						else if onSend != nil { Text("Allow Sharing and Send") }
						else { Text("Allow Sharing") }
					}
					.buttonStyle(PrimaryButton())
					.accessibilityIdentifier("sharing.confirm")
					Button("Cancel", role: .cancel) { dismiss() }.frame(minHeight: 44)
						.accessibilityIdentifier("sharing.cancel")
				}.padding(.horizontal, 20).padding(.top, 12).background(.bar)
			}
			.navigationBarTitleDisplayMode(.inline)
		}
	}

	private func row(_ icon: String, _ title: LocalizedStringKey, _ detail: LocalizedStringKey) -> some View {
		HStack(alignment: .top, spacing: 14) {
			Image(systemName: icon).foregroundStyle(Color.brand).frame(width: 24)
			VStack(alignment: .leading, spacing: 6) {
				Text(title).font(.headline)
				Text(detail).font(.subheadline).foregroundStyle(.secondary).lineSpacing(3)
			}
		}
	}
}
