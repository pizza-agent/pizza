import { describe, expect, it } from "vitest";
import { type AxNode, type AxRef, formatAxTree } from "../src/core/browser/ax-snapshot.js";

describe("formatAxTree", () => {
	it("emits roles, names, and refs for interactive nodes and deduplicates StaticText", () => {
		const nodes: AxNode[] = [
			{ nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Demo" }, childIds: ["2", "3", "5", "6"] },
			{ nodeId: "2", role: { value: "textbox" }, name: { value: "query" }, backendDOMNodeId: 11, childIds: [] },
			{ nodeId: "3", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 12, properties: [{ name: "disabled", value: { value: true } }], childIds: ["4"] },
			{ nodeId: "4", role: { value: "StaticText" }, name: { value: "Go" }, childIds: [] },
			{ nodeId: "5", role: { value: "textbox" }, name: { value: "Password" }, value: { value: "hunter2" }, backendDOMNodeId: 13, childIds: [] },
			{ nodeId: "6", role: { value: "paragraph" }, name: { value: "Article body paragraph" }, childIds: [] },
		];
		const refs = new Map<string, AxRef>();
		const lines: string[] = [];
		const res = formatAxTree(nodes, "sess", refs, { n: 0 }, "", 400, 800, lines);
		const output = lines.join("\n");
		expect(res.truncated).toBe(false);
		expect(output).toContain("textbox [ref=e1] query");
		expect(output).toContain("button [ref=e2] Go [disabled]");
		expect(output).not.toContain("StaticText Go");
		expect(output).toContain("textbox [ref=e3] Password [value=[redacted]]");
		expect(output).not.toContain("hunter2");
		expect(refs.get("e1")).toMatchObject({ backendDOMNodeId: 11, sessionId: "sess", role: "textbox", name: "query" });
		expect(refs.get("e2")?.backendDOMNodeId).toBe(12);
	});

	it("supports interactiveOnly (-i) and query filtering with ancestors", () => {
		const nodes: AxNode[] = [
			{ nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Shop" }, childIds: ["2", "3", "4"] },
			{ nodeId: "2", role: { value: "paragraph" }, name: { value: "Long prose text" }, childIds: [] },
			{ nodeId: "3", role: { value: "button" }, name: { value: "Add to Cart" }, backendDOMNodeId: 21, childIds: [] },
			{ nodeId: "4", role: { value: "button" }, name: { value: "Cancel" }, backendDOMNodeId: 22, childIds: [] },
		];

		const interactiveRefs = new Map<string, AxRef>();
		const interactiveLines: string[] = [];
		formatAxTree(nodes, "sess", interactiveRefs, { n: 0 }, "", 400, 800, interactiveLines, { interactiveOnly: true });
		expect(interactiveLines.join("\n")).not.toContain("Long prose text");
		expect(interactiveLines.join("\n")).toContain("Add to Cart");

		const queryRefs = new Map<string, AxRef>();
		const queryLines: string[] = [];
		formatAxTree(nodes, "sess", queryRefs, { n: 0 }, "", 400, 800, queryLines, { query: "cart" });
		const queryOut = queryLines.join("\n");
		expect(queryOut).toContain("RootWebArea Shop");
		expect(queryOut).toContain("Add to Cart");
		expect(queryOut).not.toContain("Cancel");
	});
});
