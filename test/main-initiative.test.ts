import { createPromptBuilder } from "../src/core/facade/prompt-builder.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { SqliteEventStore } from "../src/core/event-store/sqlite-store.js";
import {
	enableMainInitiative,
	initiativeState,
	interactionOrigin,
	initiativePrompt,
} from "../src/core/interaction/initiative.js";
import { createInteraction, answerInteraction } from "../src/core/interaction/store.js";
const card = { title: "认识一下？", initiative: true, fields: [{ id: "name", type: "text", label: "称呼" }] };
describe("main agent initiative isolation", () => {
	let dir: string, main: SqliteEventStore, other: SqliteEventStore;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pizza-initiative-"));
		main = new SqliteEventStore("main", join(dir, "main.sqlite"));
		other = new SqliteEventStore("project", join(dir, "project.sqlite"));
		enableMainInitiative(main);
	});
	afterEach(() => {
		vi.useRealTimers();
		main.close();
		other.close();
		rmSync(dir, { recursive: true, force: true });
	});
	it("gates initiative to explicitly registered main runtimes while preserving generic workspace cards", () => {
		expect(initiativeState(main).canSuggest).toBe(true);
		expect(initiativeState(other).canSuggest).toBe(false);
		expect(() => createInteraction(other, "a", "call", card)).toThrow("unavailable");
		expect(createInteraction(other, "a", "call", { ...card, initiative: false }).status).toBe("pending");
	});
	it("limits suggestions across main conversations and does not reset the limit on skip", () => {
		vi.useFakeTimers();
		const first = createInteraction(main, "a", "one", card);
		answerInteraction(main, "a", first.id, { kind: "skip" });
		expect(() => createInteraction(main, "b", "two", card)).toThrow("24 hours");
		vi.advanceTimersByTime(86400001);
		expect(createInteraction(main, "b", "three", card).status).toBe("pending");
		expect(other.query({ types: ["INTERACTION_REQUESTED"] })).toEqual([]);
	});
	it("keeps requested forms and task clarifications available without resetting the daily limit", () => {
		const suggestion = createInteraction(main, "a", "suggest", card);
		answerInteraction(main, "a", suggestion.id, { kind: "skip" });
		const form = { ...card, initiative: false };
		const user = (text: string) => main.append({
			type: "USER_MESSAGE", actor_id: "user", session_id: "b",
			payload: { content: text, interaction_origin: interactionOrigin(text) },
		});
		for (const text of ["请给我一张选择卡片", "show me another form"]) {
			user(text);
			const requested = createInteraction(main, "b", text, form);
			expect(requested.card.initiative).toBe(false);
			answerInteraction(main, "b", requested.id, { kind: "skip" });
		}
		user("订机票");
		expect(() => createInteraction(main, "b", "connect", { ...form, actions: [{ id: "connect", label: "Connect" }] }, "clarify")).toThrow("one skippable");
		expect(() => createInteraction(main, "a", "other", form, "clarify")).toThrow("active user");
		const clarification = createInteraction(main, "b", "date", form, "clarify");
		answerInteraction(main, "b", clarification.id, { kind: "skip" });
		expect(() => createInteraction(main, "b", "suggest-again", form)).toThrow("24 hours");
		expect(initiativeState(main).lastSuggestionAt).toBe(suggestion.createdAt);
	});

	it("does not grant a form exemption for background, negative or incidental mentions", () => {
		for (const text of ["你为什么给我表单", "请不要展示问卷", "show me my credit card", "create a form component"]) {
			expect(interactionOrigin(text)).toBe("direct");
		}
		expect(interactionOrigin("给我一个表单", "scheduler")).toBe("background");
		expect(interactionOrigin('<message from="agent:a">\nshow a form')).toBe("background");
		expect(interactionOrigin('[interaction_response]\n{"answer":{"kind":"skip"}}', "interaction")).toBe("background");
	});
	it("ignores legacy off preferences and remains enabled after restart", () => {
		main.append({type:"CUSTOM_MESSAGE",actor_id:"user",payload:{kind:"main-initiative",data:{enabled:false}}});
		main.close();
		main = new SqliteEventStore("main", join(dir, "main.sqlite"));
		enableMainInitiative(main);
		expect(initiativeState(main).enabled).toBe(true);
		expect(initiativeState(main).canSuggest).toBe(true);
		expect(createInteraction(main, "a", "user-form", { ...card, initiative: false }).status).toBe("pending");
		expect(initiativeState(other).enabled).toBe(false);
	});
	it("requires skippable unsolicited forms and exposes bounded follow-up instructions", () => {
		expect(() => createInteraction(main, "a", "one", { ...card, allowSkip: false })).toThrow("skipping");
		const prompt = initiativePrompt(main);
		expect(prompt).toContain("--max-runs 1");
		expect(prompt).toContain("Never create workspace tasks");
		expect(prompt).toContain('"canSuggest":true');
		main.append({type:"CUSTOM_MESSAGE",actor_id:"user",payload:{kind:"main-initiative",data:{enabled:false}}});
		expect(initiativePrompt(main)).toContain('"canSuggest":true');
	});
 it("retains live initiative policy on every prompt rebuild and excludes it from workspace prompts",()=>{
  const deps={cwd:dir,agentDir:undefined,mainDir:dir,memoryDir:undefined,isMainAgent:true,
   mainInitiativePrompt:()=>initiativePrompt(main),
   resourceLoader:{getAppendSystemPrompt:()=>[],getSkills:()=>({skills:[]}),getAgentsFiles:()=>({agentsFiles:[]}),getSystemPrompt:()=>undefined},
   sessionManager:{listSessions:()=>[],getActiveSessionId:()=>undefined},toolOptions:{read:{autoResizeImages:false},cli:{}}};
  const build=createPromptBuilder(deps as never);
  expect(build([])).toContain('[Main agent initiative');
  const first=createInteraction(main,"a","one",card); answerInteraction(main,"a",first.id,{kind:"skip"});expect(build([])).toContain('"canSuggest":false');
  const project=createPromptBuilder({...deps,isMainAgent:false} as never);
  expect(project([])).not.toContain('[Main agent initiative');
 });

});
