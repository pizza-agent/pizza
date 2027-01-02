import SwiftUI

struct SignInView: View {
	@Environment(CloudClient.self) private var cloud
	@State private var demo = false

	private var signInTitle: String {
		if cloud.exchanging { return String(localized: "Finishing sign-in…") }
		if cloud.signingIn { return String(localized: "Signing in…") }
		return String(localized: "Sign In or Sign Up")
	}

	var body: some View {
		GeometryReader { bounds in
			content(compact: bounds.size.height < 720)
		}
	}

	private func content(compact: Bool) -> some View {
		ScrollView {
			VStack(spacing: 0) {
				Text("Pizza").font(.system(size: 38, weight: .black, design: .rounded))
					.tracking(-1.4).padding(.top, compact ? 16 : 30)
					.frame(maxWidth: .infinity)
					.overlay(alignment: .bottomTrailing) {
						AppLanguageLink(compact: true).foregroundStyle(.secondary).disabled(cloud.signingIn)
					}
				PizzaDesk()
					.scaleEffect(compact ? 1.1 : 1.35, anchor: .bottom)
					.padding(.top, compact ? 44 : 96)
					.background(alignment: .bottom) {
						Tablecloth().frame(width: 800).offset(y: 13)
					}
					.frame(maxWidth: .infinity)
				if demo {
					VStack(spacing: 14) {
						Text("Choose a demo account").font(.title2.bold())
						Text("Explore Pizza on this iPhone without an account or computer.").font(.footnote).foregroundStyle(.secondary)
						VStack(spacing: 12) {
							ForEach(DemoAccount.allCases) { account in
								Button {
									cloud.tryDemo(account)
								} label: {
									HStack(spacing: 14) {
										VStack(alignment: .leading, spacing: 5) {
											Text(account.rawValue).font(.headline)
											Text(account == .tom ? String(localized: "Switch computers, browse workspaces and review requests") : String(localized: "Start with an empty list and connect your first computer"))
												.font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.leading)
										}
										Spacer()
										Image(systemName: "arrow.right").font(.body.bold())
									}
									.padding(16)
									.background(.background, in: RoundedRectangle(cornerRadius: 22))
									.overlay(RoundedRectangle(cornerRadius: 22).stroke(.primary.opacity(0.1)))
									.shadow(color: .black.opacity(0.045), radius: 8, y: 3)
								}
								.buttonStyle(.plain)
								.accessibilityIdentifier("login.\(account.rawValue)")
							}
						}
						Button("Back to Sign In") { demo = false }.frame(minHeight: 44)
					}.padding(.top, 36)
				} else {
					VStack(spacing: 12) {
						Text("Pick up where you left off").font(compact ? .title2.bold() : .title.bold())
							.multilineTextAlignment(.center)
						Text("Sign in with the account you use on your computer.\nNew to Pizza? We’ll create an account for you.")
							.font(compact ? .subheadline : .callout).foregroundStyle(.secondary)
							.multilineTextAlignment(.center).lineSpacing(4)
					}
					.padding(.top, 36)
					VStack(spacing: 14) {
						Button { cloud.login() } label: {
							HStack {
								if cloud.signingIn { ProgressView().tint(Color.canvas) }
								Text(signInTitle)
							}.frame(maxWidth: .infinity, minHeight: 54)
						}
						.buttonStyle(PrimaryButton())
						.accessibilityIdentifier("login.pizza")
						.disabled(cloud.signingIn)
						if let notice = cloud.notice {
							Text(notice).font(.callout).foregroundStyle(.primary)
								.multilineTextAlignment(.center).accessibilityIdentifier("login.notice")
						} else {
							Text("Use Apple, Google or GitHub").font(.footnote).foregroundStyle(.secondary)
						}
						if cloud.deletedAccount {
							Text("If you used Apple, check Sign in with Apple in Settings and remove Pizza if it’s still listed.")
								.font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
							Link("Manage Sign in with Apple", destination: URL(string: "https://account.apple.com/")!)
								.accessibilityIdentifier("login.appleRevocation")
						}
						Button(cloud.signingIn ? String(localized: "Cancel Sign-In") : String(localized: "Try the Demo")) {
							if cloud.signingIn { cloud.cancelLogin() } else { demo = true }
						}
						.font(.subheadline.weight(.medium)).frame(minHeight: 44)
						HStack(spacing: 24) {
							Link("Privacy Policy", destination: PizzaLinks.privacy)
							Link("Help", destination: PizzaLinks.support)
						}.font(.footnote).foregroundStyle(.secondary).frame(minHeight: 44)
					}
					.padding(.top, 24)
				}
			}
			.padding(.horizontal, 24).padding(.bottom, 20)
		}
		.background {
			LinearGradient(colors: [headerColor, .orange.opacity(0.17), .canvas, .canvas],
				startPoint: .top, endPoint: .bottom).ignoresSafeArea()
		}
	}
}

private let headerColor = Color(uiColor: UIColor { traits in
	traits.userInterfaceStyle == .dark
		? UIColor(red: 0.14, green: 0.12, blue: 0.10, alpha: 1)
		: UIColor(red: 1, green: 0.971, blue: 0.913, alpha: 1)
})

private struct Tablecloth: View {
	var body: some View {
		Canvas { c, size in
			for row in 0..<5 {
				for col in 0...Int(size.width / 20) where (row + col).isMultiple(of: 2) {
					c.fill(Path(CGRect(x: CGFloat(col * 20), y: CGFloat(row * 12), width: 20, height: 12)), with: .color(.orange.opacity(0.10)))
				}
			}
		}
		.frame(height: 60)
		.mask(LinearGradient(colors: [.clear, .black, .clear], startPoint: .top, endPoint: .bottom))
	}
}
