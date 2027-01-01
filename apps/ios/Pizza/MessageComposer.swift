import SwiftUI
import UIKit

/// Cloudflare and the desktop both measure the wire limit in UTF-16 units.
struct MessageDraft {
	static let limit = 4096
	let text: String

	var count: Int { text.utf16.count }
	var tooLong: Bool { count > Self.limit }
	// A pasted byte order mark is whitespace to JavaScript's trimStart().
	// Match the relay without modifying the original text or cursor offsets.
	private var firstContent: Unicode.Scalar? {
		text.unicodeScalars.first { !$0.properties.isWhitespace && $0.value != 0xFEFF }
	}
	var command: Bool { firstContent == "/" }
	var valid: Bool {
		guard !tooLong, let firstContent else { return false }
		return firstContent != "/"
	}
}

/// Keep selection when moving between the inline and expanded editors.
/// UITextView uses UTF-16 offsets, including for emoji and composed characters.
private final class DraftSelection {
	var range: NSRange?

	func wrapInCode(_ text: String) -> String {
		let selected = range.flatMap { Range($0, in: text) } ?? (text.endIndex..<text.endIndex)
		let before = text[..<selected.lowerBound]
		let after = text[selected.upperBound...]
		let code = text[selected]
		let fence = String(repeating: "`", count: max(3, (code.split(whereSeparator: { $0 != "`" }).map(\.count).max() ?? 0) + 1))
		let start = String(before) + (before.isEmpty || before.last?.isNewline == true ? "" : "\n") + fence + "\n"
		let end = (code.last?.isNewline == true ? "" : "\n") + fence + (after.first?.isNewline == true ? "" : "\n")
		range = NSRange(location: start.utf16.count, length: code.utf16.count)
		return start + String(code) + end + String(after)
	}
}

struct MessageComposer: View {
	@Binding var text: String
	@Binding var focused: Bool
	let identifier: String
	let destination: String
	let connected: Bool
	let running: Bool
	let pendingApproval: Bool
	let waiting: Bool
	let sending: Bool
	let send: () -> Void
	let stop: (() -> Void)?
	var needsSharingPermission = false
	@State private var askInline = false
	@State private var askExpanded = false

	@State private var expanded = false
	@State private var expandedFocus = false
	@State private var marking = false
	@State private var selection = DraftSelection()
	@Environment(\.accessibilityReduceMotion) private var reduceMotion

	private var draft: MessageDraft { MessageDraft(text: text) }
	private var canSend: Bool { connected && !running && !pendingApproval && !waiting && !marking && draft.valid }
	private var placeholder: String {
		if !connected { return String(localized: "Offline. Keep writing your draft") }
		if running || pendingApproval { return String(localized: "Draft your next message…") }
		return String(localized: "Message Pizza")
	}

	var body: some View {
		VStack(spacing: 6) {
			if running {
				HStack {
					Label(pendingApproval ? String(localized: "Awaiting approval") : String(localized: "Working"), systemImage: pendingApproval ? "shield" : "waveform")
						.foregroundStyle(.secondary)
					Spacer()
					if let stop {
						Button(action: stop) {
							Label("Stop", systemImage: "stop.fill")
								.padding(.horizontal, 12).padding(.vertical, 6)
								.background(Color.primary.opacity(0.065), in: Capsule())
								.frame(minHeight: 40).contentShape(Rectangle())
						}
						.accessibilityLabel("Stop task")
						.disabled(!connected || waiting)
					}
				}
				.font(.subheadline.weight(.medium)).buttonStyle(.plain).padding(.horizontal, 6)
			}
			VStack(spacing: 0) {
				HStack(alignment: .bottom, spacing: 0) {
					editor(large: false).padding(.leading, 10).padding(.trailing, 4)
					if !focused {
						expandButton
						sendButton
					}
				}
				if focused { tools(large: false) }
			}
			.padding(6)
			.background(Color.surface, in: RoundedRectangle(cornerRadius: 25, style: .continuous))
			.overlay {
				RoundedRectangle(cornerRadius: 25, style: .continuous)
					.strokeBorder(draft.tooLong ? Color.red : focused ? Color.brand.opacity(0.6) : .primary.opacity(0.08),
								  lineWidth: focused || draft.tooLong ? 1.25 : 0.75)
					.allowsHitTesting(false)
			}
			if !expanded { validation }
		}
		.padding(.horizontal, 14).padding(.vertical, 8)
		.background(.background)
		.layoutPriority(1)
		.sheet(isPresented: $expanded) {
			NavigationStack {
				VStack(spacing: 4) {
					editor(large: true)
						.frame(maxWidth: .infinity, maxHeight: .infinity)
						.padding(.horizontal, 20)
					validation
					Divider()
					tools(large: true).padding(.horizontal, 14).padding(.bottom, 6)
				}
				.navigationBarTitleDisplayMode(.inline)
				.toolbar {
					ToolbarItem(placement: .principal) {
						VStack(spacing: 2) {
							Text("Edit Message").font(.headline)
							Text(destination).font(.caption).foregroundStyle(.secondary).lineLimit(1)
						}
					}
					ToolbarItem(placement: .confirmationAction) {
						Button("Done") { expanded = false }
					}
				}
			}
			.presentationDragIndicator(.visible)
			.onAppear { expandedFocus = true }
			.onDisappear { expandedFocus = false }
		}
	}

	private func editor(large: Bool) -> some View {
		PromptField(text: $text, focused: large ? $expandedFocus : $focused, marking: $marking,
					selection: selection, large: large, placeholder: placeholder,
					identifier: large ? "composer.expanded" : identifier, submit: submit)
			.sheet(isPresented: large ? $askExpanded : $askInline) {
				TaskSharing(onSend: completeSubmission)
			}
			.frame(minHeight: 44)
			.overlay(alignment: .topLeading) {
				if text.isEmpty {
					Text(placeholder).foregroundStyle(.secondary).lineLimit(1).padding(.top, 11)
						.allowsHitTesting(false).accessibilityHidden(true)
				}
			}
			.disabled(sending)
	}

	private var expandButton: some View {
		Button {
			focused = false
			expanded = true
		} label: {
			Image(systemName: "arrow.up.left.and.arrow.down.right").frame(width: 44, height: 44).contentShape(Rectangle())
		}
		.buttonStyle(.plain).foregroundStyle(.secondary)
		.disabled(marking || sending)
		.accessibilityLabel("Expand editor").accessibilityIdentifier("composer.expand")
	}

	private func tools(large: Bool) -> some View {
		HStack(spacing: 0) {
			Button {
				text = selection.wrapInCode(text)
				if large { expandedFocus = true } else { focused = true }
			} label: {
				Image(systemName: "chevron.left.forwardslash.chevron.right")
					.frame(width: 44, height: 44).contentShape(Rectangle())
			}
			.disabled(marking || sending)
			.accessibilityLabel("Insert code block").accessibilityIdentifier("composer.code")
			if !large { expandButton }
			Spacer(minLength: 2)
			if large || draft.count >= 3600 {
				Text("\(draft.count) / \(MessageDraft.limit)")
					.font(.caption.monospacedDigit()).lineLimit(1).minimumScaleFactor(0.75)
					.foregroundStyle(draft.tooLong ? Color.red : .secondary)
					.accessibilityIdentifier("composer.count")
			}
			if !large || expandedFocus {
				Button {
					if large { expandedFocus = false } else { focused = false }
				} label: {
					Image(systemName: "keyboard.chevron.compact.down")
						.frame(width: 44, height: 44).contentShape(Rectangle())
				}.accessibilityLabel("Dismiss keyboard").accessibilityIdentifier("composer.dismiss")
			}
			if large { sendButton.accessibilityIdentifier("composer.expanded.send") }
			else { sendButton }
		}
		.font(.body.weight(.medium)).buttonStyle(.plain).foregroundStyle(.secondary)
	}

	@ViewBuilder private var validation: some View {
		if draft.tooLong {
			Text("Shorten your message by \(draft.count - MessageDraft.limit) characters.")
				.font(.caption).foregroundStyle(.red).accessibilityIdentifier("composer.limit")
		} else if draft.command {
			Text("Slash commands aren’t available on iPhone. Describe the task in a message.")
				.font(.caption).foregroundStyle(.secondary).accessibilityIdentifier("composer.command")
		}
	}

	private func submit() {
		guard canSend else { return }
		if needsSharingPermission {
			if expanded { askExpanded = true } else { askInline = true }
			return
		}
		completeSubmission()
	}

	private func completeSubmission() {
		guard canSend else { return }
		focused = false
		expandedFocus = false
		expanded = false
		send()
	}

	private var sendButton: some View {
		Button(action: submit) {
			ZStack {
				Circle().fill(canSend ? Color.brand : Color.primary.opacity(0.09)).frame(width: 36, height: 36)
				if sending { ProgressView().controlSize(.small) }
				else {
					Image(systemName: "arrow.up").font(.system(size: 19, weight: .bold))
						.foregroundStyle(canSend ? Color.canvas : .secondary)
				}
			}.frame(width: 44, height: 44).contentShape(Circle())
		}
		.buttonStyle(.plain)
		.accessibilityLabel(sending ? String(localized: "Sending") : String(localized: "Send message"))
		.disabled(!canSend)
		.animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: canSend)
	}
}

// A native text view keeps the IME's marked text and supports hardware
// keyboards. Plain Return always inserts a newline.
private final class PromptTextView: UITextView {
	var submit: (() -> Void)?
	override var keyCommands: [UIKeyCommand]? {
		[UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(sendMessage))]
	}
	@objc private func sendMessage() {
		if markedTextRange == nil { submit?() }
	}
}

private struct PromptField: UIViewRepresentable {
	@Binding var text: String
	@Binding var focused: Bool
	@Binding var marking: Bool
	let selection: DraftSelection
	let large: Bool
	let placeholder: String
	let identifier: String
	let submit: () -> Void

	func makeCoordinator() -> Coordinator { Coordinator(self) }

	func makeUIView(context: Context) -> PromptTextView {
		let view = PromptTextView()
		view.delegate = context.coordinator
		view.backgroundColor = .clear
		view.font = .preferredFont(forTextStyle: .body)
		view.adjustsFontForContentSizeCategory = true
		view.textContainerInset = UIEdgeInsets(top: 11, left: 0, bottom: 11, right: 0)
		view.textContainer.lineFragmentPadding = 0
		view.autocapitalizationType = .none
		view.autocorrectionType = .no
		view.spellCheckingType = .no
		view.smartDashesType = .no
		view.smartQuotesType = .no
		view.smartInsertDeleteType = .no
		view.returnKeyType = .default
		view.accessibilityIdentifier = identifier
		view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
		return view
	}

	func sizeThatFits(_ proposal: ProposedViewSize, uiView: PromptTextView, context: Context) -> CGSize? {
		guard let width = proposal.width, width > 0 else { return nil }
		if large, let height = proposal.height { return CGSize(width: width, height: height) }
		let fitting = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
		let maxHeight = min(146, (uiView.font?.lineHeight ?? 22) * 5 + 22)
		// The keyboard can leave less than five lines on a small screen.
		// Let UITextView scroll inside the proposed height instead of drawing
		// over the preceding message.
		let available = min(proposal.height ?? maxHeight, maxHeight)
		return CGSize(width: width, height: max(44, ceil(min(available, fitting.height))))
	}

	func updateUIView(_ view: PromptTextView, context: Context) {
		let delegate = context.coordinator
		delegate.parent = self
		delegate.updating = true
		defer { delegate.updating = false }
		view.submit = submit
		view.accessibilityLabel = placeholder
		if view.isEditable != context.environment.isEnabled { view.isEditable = context.environment.isEnabled }
		if view.markedTextRange == nil && view.text != text {
			view.text = text
			let range = selection.range ?? NSRange(location: text.utf16.count, length: 0)
			if NSMaxRange(range) <= text.utf16.count {
				view.selectedRange = range
				view.scrollRangeToVisible(range)
			}
		}
		if focused != view.isFirstResponder {
			DispatchQueue.main.async { [weak view] in
				guard let view, view.window != nil else { return }
				if delegate.parent.focused && view.isEditable { view.becomeFirstResponder() }
				else { view.resignFirstResponder() }
			}
		}
	}

	final class Coordinator: NSObject, UITextViewDelegate {
		var parent: PromptField
		var updating = false
		init(_ parent: PromptField) { self.parent = parent }

		func textViewDidBeginEditing(_ view: UITextView) {
			if !updating && !parent.focused { parent.focused = true }
		}
		func textViewDidEndEditing(_ view: UITextView) {
			guard !updating else { return }
			if parent.focused { parent.focused = false }
			if parent.marking { parent.marking = false }
		}
		func textViewDidChangeSelection(_ view: UITextView) {
			if !updating && view.isFirstResponder {
				parent.selection.range = view.selectedRange
				parent.marking = view.markedTextRange != nil
			}
		}
		func textViewDidChange(_ view: UITextView) {
			guard !updating else { return }
			parent.selection.range = view.selectedRange
			parent.marking = view.markedTextRange != nil
			parent.text = view.text
			view.invalidateIntrinsicContentSize()
		}
	}
}
