import { describe, expect, it } from "vitest";
import { type AxNode, type AxRef, formatAxTree } from "../src/core/browser/ax-snapshot.js";

describe("formatAxTree", () => {
	it("emits roles, names, and refs for interactive nodes", () => {
		const nodes: AxNode[] = [
			{ nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Demo" }, childIds: ["2", "3"] },
			{ nodeId: "2", role: { value: "textbox" }, name: { value: "query" }, backendDOMNodeId: 11, childIds: [] },
			{ nodeId: "3", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 12, properties: [{ name: "disabled", value: { value: true } }], childIds: [] },
		];
		const refs = new Map<string, AxRef>();
		const lines: string[] = [];
		formatAxTree(nodes, "sess", refs, { n: 0 }, "", 400, 800, lines);
		expect(lines.join("\n")).toContain("textbox [ref=e1] query");
		expect(lines.join("\n")).toContain("button [ref=e2] Go [disabled]");
		expect(refs.get("e1")).toEqual({ backendDOMNodeId: 11, sessionId: "sess" });
		expect(refs.get("e2")?.backendDOMNodeId).toBe(12);
	});
});
