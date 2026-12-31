import SwiftUI

struct SignInView: View {
	@Environment(CloudClient.self) private var cloud
	@State private var demo = false
	@Environment(DemoRelay.self) private var relay

	var body: some View {
		ScrollView {
			VStack(spacing: 0) {
				Text("Pizza").font(.system(size: 38, weight: .black, design: .rounded))
					.tracking(-1.4).padding(.top, 30)
				PizzaDesk()
					.scaleEffect(1.35, anchor: .bottom)
					.padding(.top, 96)
					.background(alignment: .bottom) {
						Tablecloth().frame(width: 800).offset(y: 13)
					}
					.frame(maxWidth: .infinity)
				if demo {
					VStack(spacing: 14) {
						Text("选择演示账号").font(.title2.bold())
						Text("无需电脑和账号，所有操作都在本机模拟。").font(.footnote).foregroundStyle(.secondary)
						VStack(spacing: 12) {
							ForEach(DemoAccount.allCases) { account in
								Button {
									relay.signIn(account)
								} label: {
									HStack(spacing: 14) {
										VStack(alignment: .leading, spacing: 5) {
											Text(account.rawValue).font(.headline)
											Text(account == .tom ? "切换电脑、查看工作区和审批任务" : "从空列表开始，体验连接第一台电脑")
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
						Button("返回登录") { demo = false }.frame(minHeight: 44)
					}.padding(.top, 36)
				} else {
					VStack(spacing: 12) {
						Text("接着电脑上的工作").font(.title.bold())
						Text("用电脑端的 Pizza 账号登录。\n首次登录会自动创建账号。")
							.font(.callout).foregroundStyle(.secondary)
							.multilineTextAlignment(.center).lineSpacing(4)
					}
					.padding(.top, 36)
					VStack(spacing: 14) {
						Button { cloud.login() } label: {
							HStack {
								if cloud.signingIn { ProgressView().tint(Color.canvas) }
								Text(cloud.exchanging ? "正在完成登录…" : cloud.signingIn ? "正在登录…" : "登录或注册 Pizza")
							}.frame(maxWidth: .infinity, minHeight: 54)
						}
						.buttonStyle(PrimaryButton())
						.accessibilityIdentifier("login.pizza")
						.disabled(cloud.signingIn)
						Text("支持 Apple、Google 和 GitHub").font(.footnote).foregroundStyle(.secondary)
						if let notice = cloud.notice {
							Text(notice).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
						}
						Button(cloud.signingIn ? "取消登录" : "体验演示") {
							if cloud.signingIn { cloud.cancelLogin() } else { demo = true }
						}
						.font(.subheadline.weight(.medium)).frame(minHeight: 44)
						HStack(spacing: 24) {
							Link("隐私政策", destination: PizzaLinks.privacy)
							Link("使用帮助", destination: PizzaLinks.support)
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
		.accessibilityLabel("切换电脑，当前为\(store.computer.rawValue)")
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
						.accessibilityLabel("账号与设置")
					}
					VStack(alignment: .leading, spacing: 8) {
						Text(relay.connection == nil ? "我的电脑" : "切换电脑").font(.largeTitle.bold())
						if !relay.devices.isEmpty {
							let online = relay.devices.filter { !$0.offline }.count
							Text("\(online) 台在线，共 \(relay.devices.count) 台电脑")
								.foregroundStyle(.secondary).font(.subheadline)
						}
					}
					if relay.devices.isEmpty {
						VStack(spacing: 12) {
							PizzaDesk()
							Text("还没有电脑登录").font(.headline)
							Text("在电脑上打开 Pizza，用 \(account.email) 登录。")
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
						Label("添加电脑", systemImage: "plus.circle.fill")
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
						Text("消息通过云端转发，任务在选中的电脑上运行。")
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
		if device.offline { return "查看上次同步的会话" }
		var activity = [device.computer.system]
		if !device.running.isEmpty { activity.append("\(device.running.count) 项进行中") }
		if !device.pending.isEmpty { activity.append("\(device.pending.count) 项待确认") }
		if activity.count == 1 { activity.append("空闲") }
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
						Text(device.offline ? "离线" : "在线").font(.caption.weight(.medium))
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
				.accessibilityLabel(current ? "已选择" : "进入")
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
				Text("在电脑端登录 Pizza").font(.title2.bold())
				Text("在电脑上打开 Pizza，进入「账号与用量」，用下方账号登录并允许手机访问。电脑会自动出现在列表里。")
					.font(.callout).lineSpacing(5)
				HStack(spacing: 12) {
					AccountLabel(account: account)
					Spacer()
				}
				.padding().background(Color.surface, in: RoundedRectangle(cornerRadius: 18))
				if relay.devices.contains(where: { $0.computer == .studio }) {
					Label("Mac Studio 已登录", systemImage: "checkmark.circle.fill").foregroundStyle(Color.success)
				} else {
					Button {
						relay.desktopSignIn(as: account, computer: .studio)
						dismiss()
					} label: {
						Text("模拟 Mac Studio 登录").frame(maxWidth: .infinity, minHeight: 52)
					}
					.buttonStyle(PrimaryButton())
				}
				Text("演示只会添加一台示例电脑。").font(.footnote).foregroundStyle(.secondary)
			}
			.padding(24)
		}
		.navigationTitle("添加电脑")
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
				Text("演示使用本地示例数据，不会连接真实电脑或执行命令。")
			}
			if let current = relay.connection?.device {
				Section(current.computer.rawValue) {
					@Bindable var device = current
					Toggle("模拟离线", isOn: $device.offline)
				}
			}
			Section("外观") {
				Toggle("跟随系统", isOn: $followSystem)
				if !followSystem { Toggle("深色模式", isOn: $darkMode) }
			}
			Section {
				Link("隐私政策", destination: PizzaLinks.privacy)
				Link("使用帮助", destination: PizzaLinks.support)
			}
			Button("退出登录", role: .destructive) { confirmLogout = true }
				.confirmationDialog("退出后会清除这部手机上的草稿。电脑上的任务将继续运行。",
					isPresented: $confirmLogout, titleVisibility: .visible) {
					Button("退出此账号", role: .destructive, action: signOut)
				}
		}
		.navigationTitle("账号与设置")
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
			Label("这台电脑已离线，切换电脑", systemImage: "wifi.slash")
				.font(.subheadline)
				.frame(maxWidth: .infinity, minHeight: 44)
				.background(.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
		}
		.sheet(isPresented: $showDevice) { ComputersView(account: store.owner) }
	}
}
