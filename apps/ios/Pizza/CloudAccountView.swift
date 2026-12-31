import SwiftUI

enum PizzaLinks {
	static let privacy = URL(string: "https://pizza.hertzbeat.com/privacy/")!
	static let support = URL(string: "https://pizza.hertzbeat.com/support/")!
}

struct CloudAccountView: View {
	@Environment(CloudClient.self) private var cloud
	@Environment(\.dismiss) private var dismiss
	@State private var signOut = false
	@State private var confirmDeletion = false

	var body: some View {
		NavigationStack {
			Form {
				Section {
					Label(cloud.user?.displayName ?? "Pizza", systemImage: "person.crop.circle")
						.font(.headline)
				} footer: {
					Text("同一账号可以访问已开启「允许手机访问」的电脑。关闭电脑上的开关即可断开。")
				}
				Section {
					Link(destination: PizzaLinks.privacy) { Label("隐私政策", systemImage: "hand.raised") }
					Link(destination: PizzaLinks.support) { Label("使用帮助", systemImage: "questionmark.circle") }
				}
				Section {
					Button("退出登录") { signOut = true }
						.disabled(cloud.signingIn)
						.confirmationDialog("退出登录", isPresented: $signOut) {
							Button("退出此账号", role: .destructive) { cloud.logout() }
						} message: { Text("清除此 iPhone 上的登录和草稿。电脑上的任务会继续运行。") }
				}
				Section {
					if cloud.signingIn {
						HStack {
							ProgressView()
							Text(cloud.deleting ? "正在删除账号…" : "正在验证身份…")
							Spacer()
							if !cloud.deleting { Button("取消") { cloud.cancelLogin() } }
						}
					} else {
						Button("删除账号", role: .destructive) { confirmDeletion = true }
							.confirmationDialog("永久删除当前 Pizza 账号？", isPresented: $confirmDeletion, titleVisibility: .visible) {
								Button("验证身份并删除", role: .destructive) { cloud.deleteAccount() }
							} message: {
								Text("请在浏览器中核对账号。授权后会立即永久删除账号、云端资料、用量和通知登记，并让所有设备退出登录。此操作无法撤销。")
							}
					}
					if let notice = cloud.notice { Text(notice).font(.footnote).foregroundStyle(.secondary) }
				} footer: {
					Text("删除不会清除电脑上的本地项目、历史对话和设置。使用 Apple 登录的用户还可在系统设置 → Apple 账户 → 通过 Apple 登录中停止授权 Pizza。")
				}
			}
			.navigationTitle("账号与隐私")
			.navigationBarTitleDisplayMode(.inline)
			.toolbar {
				ToolbarItem(placement: .confirmationAction) {
					Button("完成") { dismiss() }.disabled(cloud.signingIn)
				}
			}
			.interactiveDismissDisabled(cloud.signingIn)
		}
	}
}
