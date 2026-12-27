import { describe, expect, it } from "vitest";
import {
	powerShellCommandFirstWords,
	splitPowerShellSegments,
	splitPowerShellWords,
} from "../src/core/exec/powershell-words.js";
import { checkShellPolicy, shellCommandFirstWords } from "../src/core/tools/shell.js";

describe("PowerShell policy lexer", () => {
	it("finds command words across PowerShell separators", () => {
		expect(powerShellCommandFirstWords("Get-ChildItem | Select-String foo")).toEqual([
			"Get-ChildItem",
			"Select-String",
		]);
		expect(powerShellCommandFirstWords("Get-ChildItem; Remove-Item x && Write-Output done")).toEqual([
			"Get-ChildItem",
			"Remove-Item",
			"Write-Output",
		]);
	});

	it("respects PowerShell quotes, comments and line continuation", () => {
		expect(splitPowerShellWords("Get-ChildItem 'C:\\Program Files' \"has space\"")).toEqual([
			"Get-ChildItem",
			"C:\\Program Files",
			"has space",
		]);
		expect(powerShellCommandFirstWords("Get-ChildItem 'a;b' # ; Remove-Item x")).toEqual(["Get-ChildItem"]);
		expect(splitPowerShellSegments("Get-ChildItem `\n | Select-String foo")).toEqual([
			"Get-ChildItem `\n ",
			" Select-String foo",
		]);
	});

	it("handles the PowerShell call operator and nested script blocks", () => {
		expect(powerShellCommandFirstWords("& 'C:\\Program Files\\foo.exe' --flag")).toEqual([
			"C:\\Program Files\\foo.exe",
		]);
		expect(powerShellCommandFirstWords("Get-ChildItem | ForEach-Object { Remove-Item $_ }")).toEqual([
			"Get-ChildItem",
			"ForEach-Object",
			"Remove-Item",
		]);
		expect(powerShellCommandFirstWords("if ($true) { Remove-Item foo }")).toEqual(["Remove-Item"]);
		expect(powerShellCommandFirstWords("$x = Get-ChildItem; $x | Remove-Item")).toEqual([
			"Get-ChildItem",
			"Remove-Item",
		]);
	});

	it("does not treat variable expressions as command words", () => {
		expect(powerShellCommandFirstWords("Write-Output $env:PATH; $x = 1")).toEqual(["Write-Output"]);
		expect(powerShellCommandFirstWords("Get-ChildItem | Where-Object { $_.Name -eq 'x' }")).toEqual([
			"Get-ChildItem",
			"Where-Object",
		]);
	});
});

describe("PowerShell shell policy", () => {
	it("detects commands nested in PowerShell script blocks", () => {
		const command = "Get-ChildItem | ForEach-Object { Remove-Item $_ }";
		expect(checkShellPolicy(command, { deny: ["Remove-Item"] }, "powershell")).toContain('"Remove-Item"');
		// The POSIX lexer does not see the inner script-block command.
		expect(checkShellPolicy(command, { deny: ["Remove-Item"] }, "bash")).toBeUndefined();
	});

	it("checks commands launched through the call operator", () => {
		const command = "& 'C:\\Tools\\remove.exe' target";
		expect(checkShellPolicy(command, { allow: ["Get-ChildItem"] }, "powershell")).toContain("remove.exe");
	});

	it("keeps allow-list behavior for the first command", () => {
		expect(checkShellPolicy("Get-ChildItem | Select-String foo", { allow: ["Get-ChildItem", "Select-String"] }, "powershell")).toBeUndefined();
		expect(checkShellPolicy("Remove-Item foo", { allow: ["Get-ChildItem"] }, "powershell")).toContain('"Remove-Item"');
	});

	it("keeps the default POSIX behavior when no kind is supplied", () => {
		const command = "echo a | Remove-Item x";
		expect(shellCommandFirstWords(command)).toEqual(["echo", "Remove-Item"]);
	});
});
