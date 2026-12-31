import SwiftUI

/// Follow layout changes while composing, but don't pull someone reading
/// earlier messages back to the end on every update.
struct MessageTimeline<Revision: Equatable, Content: View>: View {
	let revision: Revision
	@Binding var composing: Bool
	@ViewBuilder let content: () -> Content
	@State private var readingHistory = false
	@State private var aboveLatest = false

	var body: some View {
		ScrollViewReader { proxy in
			GeometryReader { viewport in
				ScrollView {
					VStack(alignment: .leading, spacing: 19) {
						content()
						Color.clear.frame(height: 1).id("latest")
					}
					.padding(.horizontal, 18).padding(.top, 18)
					.frame(maxWidth: .infinity, minHeight: viewport.size.height, alignment: .topLeading)
					.onGeometryChange(for: Bool.self) { geometry in
						guard let viewport = geometry.bounds(of: .scrollView) else { return false }
						return geometry.size.height - viewport.maxY > 36
					} action: { above in
						aboveLatest = above
						if !above { readingHistory = false }
					}
				}
				.defaultScrollAnchor(readingHistory ? nil : .bottom)
				.scrollDismissesKeyboard(.interactively)
				.simultaneousGesture(TapGesture().onEnded { composing = false })
				.simultaneousGesture(DragGesture(minimumDistance: 8).onChanged { drag in
					if aboveLatest && drag.translation.height > 8 { readingHistory = true }
				})
				.task(id: viewport.size.height) {
					// Wait until the scroll view has applied the new safe area.
					await Task.yield()
					if !Task.isCancelled && !readingHistory { proxy.scrollTo("latest", anchor: .bottom) }
				}
				.onChange(of: revision, initial: true) {
					if !readingHistory { proxy.scrollTo("latest", anchor: .bottom) }
				}
				.overlay(alignment: .bottomTrailing) {
					if readingHistory {
						Button {
							readingHistory = false
							proxy.scrollTo("latest", anchor: .bottom)
						} label: {
							Image(systemName: "arrow.down")
								.font(.body.weight(.semibold))
								.frame(width: 44, height: 44)
								.background(.regularMaterial, in: Circle())
						}
						.accessibilityLabel("Jump to latest")
						.padding(.trailing, 16).padding(.bottom, 8)
					}
				}
			}
		}
	}
}
