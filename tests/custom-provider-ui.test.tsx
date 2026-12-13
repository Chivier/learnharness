import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { KeysSection, CustomEndpointSetup } from "../components/settings/keys-section.tsx";
import { LanguageProvider } from "../components/language.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLElement | undefined;
async function mount(setup = false, locale: "en" | "zh-CN" = "en") {
	globalThis.fetch = async (input, init) => {
		assert.equal(init?.method ?? "GET", "GET", "polish interactions must not save credentials/settings");
		if (String(input).startsWith("/api/custom-provider")) return Response.json({ baseUrl: "http://fixture.invalid/v1", authMode: "keyless", keySource: "none", keyPresent: false, keyReuseRequired: false, models: [{ id: "fixture-model" }], overrides: {}, manualModels: [] }, { headers: { etag: '"fixture"' } });
		return Response.json({ keys: [], providers: [] });
	};
	host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
	await act(async () => root!.render(<LanguageProvider initialLocale={locale}><InteractionLayersProvider>{setup ? <CustomEndpointSetup onSaved={() => assert.fail("unexpected save")} /> : <KeysSection />}</InteractionLayersProvider></LanguageProvider>));
	if (!setup) await click("custom-endpoint-row-btn");
}
function element(id: string) { const node = document.querySelector<HTMLElement>(`[data-testid="${id}"]`); assert.ok(node, id); return node; }
async function click(id: string) { await act(async () => element(id).dispatchEvent(new dom.window.Event("click", { bubbles: true }))); }
async function selectMode(value: string) {
	const select = element("custom-auth-mode");
	Object.defineProperty(select, "value", { value, configurable: true });
	await act(async () => select.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
}
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); root = undefined; host = undefined; globalThis.fetch = originalFetch; });
for (const setup of [false, true]) {
	test(`${setup ? "Setup" : "Settings"} hides key input in Keyless and reveals it only in API key mode`, async () => {
		await mount(setup);
		assert.equal(document.querySelector('[data-testid="custom-key-input"]'), null);
		await selectMode("apiKey"); assert.equal(element("custom-key-input").getAttribute("type"), "password");
		await selectMode("keyless"); assert.equal(document.querySelector('[data-testid="custom-key-input"]'), null);
		assert.ok(element("custom-save"));
	});
}
test("model controls use approved effort labels, right-align Save limits, and group help below", async () => {
	await mount();
	const select = element("custom-pin-reasoning-fixture-model");
	assert.equal(select.getAttribute("aria-label"), "fixture-model reasoning effort support");
	assert.deepEqual(Array.from(select.children).map(option => option.textContent), ["Reasoning effort: Use reported", "Reasoning effort: Supported", "Reasoning effort: Not supported"]);
	assert.deepEqual(Array.from(select.children).map(option => option.getAttribute("value")), ["", "on", "off"], "capability values unchanged");
	const save = element("custom-pins-save"); assert.ok(save.classList.contains("ml-auto")); assert.equal(save.parentElement!.lastElementChild, save);
	const help = element("custom-help"); assert.equal(element("custom-budget-help").parentElement, help); assert.equal(element("custom-reasoning-help").parentElement, help);
	const children = Array.from(element("custom-endpoint-editor").children); assert.ok(children.indexOf(help) > children.indexOf(element("custom-pins")));
	assert.match(help.textContent ?? "", /do not resize backend context/); assert.match(help.textContent ?? "", /Off may not disable/);
});

test("manual reasoning exposes conservative defaults and resets to the reported state", async () => {
	await mount();
	const select = element("custom-pin-reasoning-fixture-model");
	async function change(value: string) {
		Object.defineProperty(select, "value", { value, configurable: true });
		await act(async () => select.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
	}
	await change("on");
	for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
		const input = element(`custom-pin-${level}-fixture-model`) as HTMLInputElement;
		assert.equal(input.checked, !["xhigh", "max"].includes(level));
	}
	await change("");
	assert.equal(document.querySelector('[data-testid="custom-pin-max-fixture-model"]'), null);
	assert.ok((element("custom-pins-save") as HTMLButtonElement).disabled);
});

test("Chinese manual effort controls send canonical xhigh and max values in the offline PATCH", async () => {
	await mount(false, "zh-CN");
	const select = element("custom-pin-reasoning-fixture-model");
	assert.match(select.textContent ?? "", /推理强度：支持/);
	Object.defineProperty(select, "value", { value: "on", configurable: true });
	await act(async () => select.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
	for (const level of ["xhigh", "max"]) {
		const control = element(`custom-pin-${level}-fixture-model`) as HTMLInputElement;
		// linkedom leaves native checkbox activation to the fixture.
		control.checked = true;
		await click(control.dataset.testid!);
	}
	const read = globalThis.fetch;
	let payload: unknown;
	globalThis.fetch = async (url, init) => {
		if (init?.method !== "PATCH") return read(url, init);
		assert.equal(String(url), "/api/custom-provider");
		payload = JSON.parse(String(init.body));
		return Response.json(payload);
	};
	assert.equal(element("custom-pins-save").textContent, "保存限制");
	await click("custom-pins-save");
	assert.deepEqual(payload, { overrides: {
		"fixture-model": { reasoning: true, reasoningEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
	} });
});
