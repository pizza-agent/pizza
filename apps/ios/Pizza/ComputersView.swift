import SwiftUI

struct SignInView: View {
	@Environment(CloudClient.self) private var cloud
	@State private var demo = false
	@Environment(DemoRelay.self) private var relay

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
									relay.signIn(account)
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

private struct AccountLabel: View {
	let account: DemoAccount

	var body: some View {
		Text(String(account.rawValue.prefix(1)))
			.font(.system(.title3, design: .rounded, weight: .bold))
			.foregroundStyle(account == .tom ? Color.brand : Color.indigo)
			.frame(width: 44, height: 44)
			.background((account == .tom ? Color.orange : Color.indigo).opacity(0.15), in: Circle())
		VStack(alignment: .leading, spacing: 3) {
			Text(account.rawValue).font(.headline)
			Text(account.email).font(.subheadline).foregroundStyle(.secondary)
		}
	}
}

struct ComputerButton: View {
	@Environment(DemoStore.self) private var store
	@Environment(\.colorScheme) private var scheme
	@State private var showDevices = false
	var compact = false

	var body: some View {
		Button {
			showDevices = true
		} label: {
			HStack(spacing: 6) {
				Circle().fill(store.offline ? .secondary : Color.green).frame(width: 8, height: 8)
				Text(store.computer.rawValue).lineLimit(1)
					.font(compact ? .caption : .subheadline.weight(.medium))
				Image(systemName: "chevron.down").font(.caption2.bold())
			}
			.padding(.horizontal, compact ? 0 : 13).padding(.vertical, compact ? 0 : 8)
			.background(.white.opacity(compact ? 0 : scheme == .dark ? 0.10 : 0.68), in: Capsule())
			.frame(minHeight: compact ? 18 : 44)
		}
		.buttonStyle(.plain)
		.accessibilityLabel("Switch computer, currently \(store.computer.rawValue)")
		.accessibilityIdentifier("computers")
		.sheet(isPresented: $showDevices) { ComputersView(account: store.owner) }
	}
}

struct ComputersView: View {
	@Environment(DemoRelay.self) private var relay
	@Environment(\.dismiss) private var dismiss
	let account: DemoAccount

	var body: some View {
		NavigationStack {
			ScrollView {
				VStack(alignment: .leading, spacing: 25) {
					HStack(spacing: 12) {
						AccountLabel(account: account)
						Spacer()
						NavigationLink {
							AccountSettings(account: account) {
								if relay.connection != nil { dismiss() }
								relay.signOut()
							}
						} label: {
							Image(systemName: "gearshape")
								.font(.title3).frame(width: 44, height: 44)
								.background(Color.canvas, in: Circle())
						}
						.buttonStyle(.plain)
						.accessibilityLabel("Account & Settings")
					}
					VStack(alignment: .leading, spacing: 8) {
						Text(relay.connection == nil ? String(localized: "My Computers") : String(localized: "Switch Computer")).font(.largeTitle.bold())
						if !relay.devices.isEmpty {
							let online = relay.devices.filter { !$0.offline }.count
							Text("\(online) of \(relay.devices.count) online")
								.foregroundStyle(.secondary).font(.subheadline)
						}
					}
					if relay.devices.isEmpty {
						VStack(spacing: 12) {
							PizzaDesk()
							Text("No computers signed in").font(.headline)
							Text("Open Pizza on your computer and sign in as \(account.email).")
								.multilineTextAlignment(.center)
								.font(.subheadline).foregroundStyle(.secondary)
						}
						.frame(maxWidth: .infinity)
					} else {
						VStack(spacing: 12) {
							ForEach(relay.devices) { device in
								let current = relay.connection?.device === device
								Button {
									if relay.connection != nil { dismiss() }
									relay.select(device)
								} label: {
									ComputerRow(device: device, current: current)
								}
								.buttonStyle(.plain)
								.accessibilityIdentifier("select.\(device.computer.rawValue)")
							}
						}
					}

					NavigationLink {
						AddComputerView(account: account)
					} label: {
						Label("Add Computer", systemImage: "plus.circle.fill")
							.font(.body.weight(.semibold))
							.frame(maxWidth: .infinity, minHeight: 48)
							.background(Color.canvas, in: Capsule())
					}
					VStack(spacing: 10) {
						HStack(spacing: 12) {
							Image(systemName: "iphone")
							Image(systemName: "arrow.left.arrow.right").font(.caption)
							Image(systemName: "icloud.fill").foregroundStyle(Color.brand)
							Image(systemName: "arrow.left.arrow.right").font(.caption)
							Image(systemName: "laptopcomputer")
						}
						.font(.title3)
						Text("Pizza Cloud relays your messages. Tasks run on the selected computer.")
							.font(.footnote).multilineTextAlignment(.center)
					}
					.frame(maxWidth: .infinity).foregroundStyle(.secondary)
				}
				.padding(.horizontal, 20).padding(.vertical, 22)
			}
			.background {
				LinearGradient(colors: [headerColor, .surface, .surface], startPoint: .top, endPoint: .bottom)
					.ignoresSafeArea()
			}
			.toolbar(.hidden, for: .navigationBar)
		}
		.presentationDragIndicator(.visible)
	}
}

private struct ComputerRow: View {
	let device: DemoStore
	let current: Bool

	private var details: String {
		if device.offline { return String(localized: "View last synced conversations") }
		var activity = [device.computer.system]
		if !device.running.isEmpty { activity.append(String(localized: "\(device.running.count) running")) }
		if !device.pending.isEmpty { activity.append(String(localized: "\(device.pending.count) awaiting approval")) }
		if activity.count == 1 { activity.append(String(localized: "Idle")) }
		return activity.joined(separator: " · ")
	}

	var body: some View {
		HStack(spacing: 14) {
			Image(systemName: device.computer.icon)
				.font(.system(size: 29, weight: .medium))
				.foregroundStyle(device.offline ? Color.secondary : .primary)
				.frame(width: 54, height: 54)
				.background(Color.surface, in: RoundedRectangle(cornerRadius: 16))
			VStack(alignment: .leading, spacing: 6) {
				HStack(spacing: 8) {
					Text(device.computer.rawValue).font(.headline)
					HStack(spacing: 4) {
						Circle().frame(width: 6, height: 6)
						Text(device.offline ? String(localized: "Offline") : String(localized: "Online")).font(.caption.weight(.medium))
					}
					.foregroundStyle(device.offline ? Color.secondary : Color.success)
				}
				Text(details).font(.footnote).foregroundStyle(.secondary)
					.multilineTextAlignment(.leading)
			}
			Spacer(minLength: 0)
			Image(systemName: current ? "checkmark.circle.fill" : "chevron.right")
				.font(current ? .title3 : .caption.bold())
				.foregroundStyle(current ? Color.brand : .secondary)
				.accessibilityLabel(current ? String(localized: "Selected") : String(localized: "Open"))
		}
		.padding(.horizontal, 15).padding(.vertical, 19)
		.background(Color.canvas, in: RoundedRectangle(cornerRadius: 23))
		.overlay(RoundedRectangle(cornerRadius: 23).stroke(current ? .orange : .primary.opacity(0.04)))
	}
}

private struct AddComputerView: View {
	@Environment(DemoRelay.self) private var relay
	@Environment(\.dismiss) private var dismiss
	let account: DemoAccount

	var body: some View {
		ScrollView {
			VStack(spacing: 24) {
				PizzaDesk().padding(.top, 18)
				Text("Sign in on your computer").font(.title2.bold())
				Text("Open “Account & usage” in Pizza on your computer. Sign in with the account below and turn on “Allow phone access”. Your computer will appear automatically.")
					.font(.callout).lineSpacing(5)
				HStack(spacing: 12) {
					AccountLabel(account: account)
					Spacer()
				}
				.padding().background(Color.surface, in: RoundedRectangle(cornerRadius: 18))
				if relay.devices.contains(where: { $0.computer == .studio }) {
					Label("Mac Studio signed in", systemImage: "checkmark.circle.fill").foregroundStyle(Color.success)
				} else {
					Button {
						relay.desktopSignIn(as: account, computer: .studio)
						dismiss()
					} label: {
						Text("Simulate Mac Studio Sign-In").frame(maxWidth: .infinity, minHeight: 52)
					}
					.buttonStyle(PrimaryButton())
				}
				Text("This demo adds a sample computer.").font(.footnote).foregroundStyle(.secondary)
			}
			.padding(24)
		}
		.navigationTitle("Add Computer")
		.navigationBarTitleDisplayMode(.inline)
		.toolbar(.visible, for: .navigationBar)
	}
}

private struct AccountSettings: View {
	@Environment(DemoRelay.self) private var relay
	@AppStorage("darkMode") private var darkMode = false
	@AppStorage("followSystem") private var followSystem = true
	@State private var confirmLogout = false
	let account: DemoAccount
	let signOut: () -> Void

	var body: some View {
		Form {
			Section {
				HStack(spacing: 12) { AccountLabel(account: account) }
			} footer: {
				Text("This demo uses sample data on this iPhone. It never connects to your computer or runs commands.")
			}
			if let current = relay.connection?.device {
				Section(current.computer.rawValue) {
					@Bindable var device = current
					Toggle("Simulate Offline Mode", isOn: $device.offline)
				}
			}
			Section("Appearance") {
				AppLanguageLink()
				Toggle("Follow System", isOn: $followSystem)
				if !followSystem { Toggle("Dark Mode", isOn: $darkMode) }
			}
			Section {
				Link("Privacy Policy", destination: PizzaLinks.privacy)
				Link("Help", destination: PizzaLinks.support)
			}
			Button("Sign Out", role: .destructive) { confirmLogout = true }
				.confirmationDialog("Signing out clears drafts on this iPhone. Tasks on your computers will keep running.",
					isPresented: $confirmLogout, titleVisibility: .visible) {
					Button("Sign Out of This Account", role: .destructive, action: signOut)
				}
		}
		.navigationTitle("Account & Settings")
		.navigationBarTitleDisplayMode(.inline)
		.toolbar(.visible, for: .navigationBar)
	}
}

struct OfflineBanner: View {
	@Environment(DemoStore.self) private var store
	@State private var showDevice = false

	var body: some View {
		Button {
			showDevice = true
		} label: {
			Label("Computer offline. Switch computers", systemImage: "wifi.slash")
				.font(.subheadline)
				.frame(maxWidth: .infinity, minHeight: 44)
				.background(.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
		}
		.sheet(isPresented: $showDevice) { ComputersView(account: store.owner) }
	}
}
