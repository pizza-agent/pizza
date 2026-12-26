import { describe, expect, it } from "vitest";
import {
	diffDesktopSnapshots,
	formatDesktopTree,
	verifyDesktopAction,
} from "../src/builtin-extensions/agent-desktop/tree-format.js";

describe("desktop tree formatter, diff, and verification", () => {
	it("formats hierarchical tree with states, children_count, and secret redaction", () => {
		const tree = {
			role: "window",
			name: "Settings",
			children: [
				{
					role: "group",
					children: [
						{ role: "button", name: "Back", ref_id: "@s1:e1", states: ["disabled"] },
						{ role: "textfield", name: "API Key", ref_id: "@s1:e2", value: "sk-live-secret" },
						{ role: "group", name: "Sidebar", ref_id: "@s1:e3", children_count: 14 },
					],
				},
			],
		};
		const formatted = formatDesktopTree(tree);
		expect(formatted.text).toContain("window Settings");
		expect(formatted.text).toContain("button [@s1:e1] Back [disabled]");
		expect(formatted.text).toContain("textfield [@s1:e2] API Key [value=[redacted]]");
		expect(formatted.text).not.toContain("sk-live-secret");
		expect(formatted.text).toContain("group [@s1:e3] Sidebar [children=14]");
		expect(formatted.orderedKeys).toEqual(["e1", "e2", "e3"]);
	});

	it("filters by --query keeping ancestors and adds truncation markers when capped", () => {
		const tree = {
			role: "window",
			name: "Mail",
			children: [
				{ role: "button", name: "Compose", ref_id: "@s1:e1" },
				{ role: "button", name: "Archive", ref_id: "@s1:e2" },
				{ role: "button", name: "Delete", ref_id: "@s1:e3" },
			],
		};
		const filtered = formatDesktopTree(tree, { query: "archive" });
		expect(filtered.text).toContain("window Mail");
		expect(filtered.text).toContain("Archive");
		expect(filtered.text).not.toContain("Compose");
		expect(filtered.text).not.toContain("Delete");

		const capped = formatDesktopTree(tree, { maxNodes: 2 });
		expect(capped.truncated).toBe(true);
		expect(capped.text).toContain("more not shown");
	});

	it("computes unchanged, localized diff, and full-tree fallback across snapshots", () => {
		const snap1 = formatDesktopTree({
			role: "window",
			name: "Notes",
			children: [
				{ role: "button", name: "Save", ref_id: "@s1:e1" },
				{ role: "textfield", name: "Title", ref_id: "@s1:e2", value: "Old" },
			],
		});
		const snap2Same = formatDesktopTree({
			role: "window",
			name: "Notes",
			children: [
				{ role: "button", name: "Save", ref_id: "@s2:e1" },
				{ role: "textfield", name: "Title", ref_id: "@s2:e2", value: "Old" },
			],
		});
		const unchanged = diffDesktopSnapshots(snap1, snap2Same, "s2");
		expect(unchanged.kind).toBe("unchanged");
		expect(unchanged.text).toContain("No change in the accessibility tree");

		const snap2Edited = formatDesktopTree({
			role: "window",
			name: "Notes",
			children: [
				{ role: "button", name: "Save", ref_id: "@s2:e1" },
				{ role: "textfield", name: "Title", ref_id: "@s2:e2", value: "Updated" },
			],
		});
		const diff = diffDesktopSnapshots(snap1, snap2Edited, "s2");
		expect(diff.kind).toBe("diff");
		expect(diff.text).toContain("~ textfield [@s2:e2] Title [value=Updated]");
		expect(diff.text).not.toContain("Save");

		const snap3Added = formatDesktopTree({
			role: "window",
			name: "Notes",
			children: [
				{ role: "button", name: "Save", ref_id: "@s3:e1" },
				{ role: "textfield", name: "Title", ref_id: "@s3:e2", value: "Updated" },
				{ role: "button", name: "Share", ref_id: "@s3:e3" },
			],
		});
		const full = diffDesktopSnapshots(snap1, snap3Added, "s3");
		expect(full.kind).toBe("full");
		expect(full.text).toContain("Share");
	});

	it("classifies post-action verification states accurately", () => {
		expect(verifyDesktopAction("type", "delivered_verified", "hello", "diff", "hello")).toBe("verified");
		expect(verifyDesktopAction("type", "delivered_verified", "wrong", "diff", "hello")).toBe("unverified (text_mismatch)");
		expect(verifyDesktopAction("click", "delivered_unverified", undefined, "unchanged")).toBe("unverified (suspected_noop)");
		expect(verifyDesktopAction("click", "delivered_unverified", undefined, "diff")).toBe("verified (tree_changed)");
	});
});
