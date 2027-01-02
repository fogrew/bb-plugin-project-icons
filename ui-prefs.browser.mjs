import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { A, setup } from "./test-fixtures/peer-host.mjs";

const output = resolve("dist/ui-prefs-browser");
await mkdir(output, { recursive: true });
const sdk = `
  import { useEffect } from "react";
  export const experimental_usePluginId = () => "project-icons";
  window.slots = { threadActions: [], overlays: {} };
  window.realtime = {};
  const rpc = { call: async (method, input) => {
    const response = await fetch("/rpc/" + method, { method: "POST", body: JSON.stringify(input ?? null) });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  } };
  export const useRpc = () => rpc;
  export function useRealtime(channel, callback) { useEffect(() => { window.realtime[channel] = callback; }, [channel, callback]); }
  export const experimental_saveFile = async () => "started";
  export function definePluginApp(register) {
    register({ slots: {
      settingsSection: ({ component }) => window.Settings = component,
      homepageSection: ({ component }) => window.Homepage = component,
      experimental_appOverlay: ({ id, component }) => window.slots.overlays[id] = component,
      experimental_threadAction: registration => window.slots.threadActions.push(registration),
    }, contentScripts: { register: () => {} } });
  }
`;
const bundle = await build({
  stdin: { contents: `
    import { createRoot } from "react-dom/client";
    import "./app";
    const Action = ({ placement }) => {
      const registration = window.slots.threadActions.find(item => item.placement === placement);
      const action = registration.item({ thread: { projectId: "${A}" }, data: registration.useData?.() });
      return action ? <button type="button">{"action-" + placement}</button> : <span>{"hidden-" + placement}</span>;
    };
    const Page = () => {
      const Updates = window.slots.overlays["sidebar-updates"];
      return <>
        <Updates />
        <window.Settings />
        <Action placement="header" />
        <Action placement="menu" />
        <window.Homepage projectId="${A}" />
      </>;
    };
    createRoot(document.getElementById("root")).render(<Page />);
  `, resolveDir: process.cwd(), loader: "tsx" },
  bundle: true, format: "esm", write: false, jsx: "automatic", outfile: "fixture.js", loader: { ".css": "empty" },
  plugins: [{ name: "sdk-fixture", setup(builder) {
    builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, () => ({ path: "sdk", namespace: "fixture" }));
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: sdk, loader: "js", resolveDir: process.cwd() }));
  } }],
});
const script = bundle.outputFiles[0].text.replaceAll("</script", "<\\/script");
const css = await readFile("app.css", "utf8");
const pageHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>UI preferences verification</title><link rel="icon" href="data:,">
<style>:root { --background: white; --foreground: #202020; --border: #777; --ring: #165dbb; --muted: #eee; --muted-foreground: #555; --accent: #eee; --accent-foreground: #111; --destructive: #aa1111; }
body { margin: 16px; font-family: sans-serif; box-sizing: border-box; }
${css}</style><div id="root"></div><script type="module">${script}</script></html>`;

const host = setup({ projects: [{ id: A, name: "Alpha" }] });
const body = request => new Promise(done => { const chunks = []; request.on("data", chunk => chunks.push(chunk)); request.on("end", () => done(Buffer.concat(chunks).toString("utf8"))); });
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname === "/") { response.writeHead(200, { "Content-Type": "text/html" }).end(pageHtml); return; }
  if (url.pathname.endsWith("/hints")) {
    const hints = await host.harness.behavior.fetchHttp("GET", "/hints");
    response.writeHead(hints.status, { "Content-Type": "application/json" }).end(await hints.text());
    return;
  }
  const route = url.pathname.match(/^\/rpc\/(\w+)$/);
  if (!route) { response.writeHead(404).end(); return; }
  try {
    const result = await host.call(route[1], JSON.parse(await body(request)));
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
  } catch (error) { response.writeHead(500).end(String(error?.message ?? error)); }
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;

const results = [];
const errors = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const step = async (name, run) => { await run(); results.push(name); console.log(`ok - ${name}`); };
try {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 900 } })).newPage();
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error" && !/\/icon\?/.test(message.location().url)) errors.push(message.text() + " " + message.location().url); });
  await page.goto(origin);
  const header = page.getByRole("checkbox", { name: "Show the button in the thread header" });
  const homepage = page.getByRole("checkbox", { name: "Show the button on the home page" });
  await header.waitFor();
  const turnOff = async box => {
    const handle = await box.elementHandle();
    await box.click();
    await page.waitForFunction(input => !input.checked && !input.closest("fieldset").disabled, handle);
  };
  const shown = async (text, visible) => page.getByText(text, { exact: true }).waitFor({ state: visible ? "visible" : "hidden" });

  await step("both buttons are shown by default and both options are checked", async () => {
    await shown("action-header", true);
    await shown("action-menu", true);
    await page.getByRole("button", { name: "Edit icon", exact: true }).waitFor();
    assert.equal(await header.isChecked(), true);
    assert.equal(await homepage.isChecked(), true);
  });
  await step("hiding the header button leaves the menu action and the home page button", async () => {
    await turnOff(header);
    await shown("hidden-header", true);
    await shown("action-menu", true);
    await page.getByRole("button", { name: "Edit icon", exact: true }).waitFor();
    assert.equal((await host.call("getUiPrefs", null)).showHeaderButton, false);
  });
  await step("hiding the home page button removes it", async () => {
    await turnOff(homepage);
    await page.getByRole("button", { name: "Edit icon", exact: true }).waitFor({ state: "detached" });
    assert.deepEqual(await host.call("getUiPrefs", null), { showHeaderButton: false, showHomepageButton: false });
  });
  await step("a change made in another window arrives over the uiPrefs channel", async () => {
    await host.call("setUiPrefs", { showHeaderButton: true, showHomepageButton: true });
    await page.evaluate(() => window.realtime.uiPrefs());
    await shown("action-header", true);
    await page.getByRole("button", { name: "Edit icon", exact: true }).waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll("input[type=checkbox]")].every(input => input.checked));
  });
  await step("every Settings checkbox sits on its label's row at checkbox size", async () => {
    await page.setViewportSize({ width: 320, height: 900 });
    for (const name of ["Show the button in the thread header", "Show the button on the home page", "Use artwork from installed plugins automatically"]) {
      const box = await page.getByRole("checkbox", { name }).boundingBox();
      const label = await page.getByText(name, { exact: true }).boundingBox();
      assert.ok(box.width <= 24, `${name}: checkbox is ${box.width}px wide`);
      assert.ok(Math.abs((box.y + box.height / 2) - (label.y + label.height / 2)) < 10, `${name}: checkbox is off its label's row`);
      assert.ok(box.x - label.x < 8 && label.width > box.width + 20, `${name}: checkbox is not at the start of its label`);
    }
    await page.screenshot({ path: resolve(output, "settings-320.png") });
  });
  assert.deepEqual(errors, []);
  await writeFile(resolve(output, "results.json"), JSON.stringify({ results, mocked: "SDK host and RPC transport; real: Settings, server plugin code, React, DOM and Chrome" }, null, 2));
  console.log(`${results.length} browser scenarios passed`);
} finally {
  await browser.close();
  server.close();
  await host.dispose();
}
