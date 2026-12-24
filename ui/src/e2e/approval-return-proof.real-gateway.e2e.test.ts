// Temporary proof spec for PR #222262. Lives only on the fork's proof branch.
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import type { BrowserContext, Page } from "playwright";
import { expect, it } from "vitest";
import { stampConfigWriteMetadata } from "../../../src/config/io.meta.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const stage = process.env.PROOF_STAGE === "before" ? "before" : "after";
const scope = process.env.PROOF_SCOPE === "global" ? "global" : "per-sender";
const BASE = "/operator";
const out = createControlUiE2eArtifactDir(`proof-${stage}-${scope}`);
const report: Record<string, unknown> = { stage, scope, basePath: BASE };
const save = () =>
  writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");

let instance: OpenClawTestInstance;
let toolNames: string[] = [];
const upstream = createServer((request, response) => {
  void (async () => {
    if (request.url?.includes("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "scripted" }] }));
      return;
    }
    const body = JSON.parse(await text(request));
    const input = JSON.stringify(body.input ?? []);
    const names = (body.tools ?? []).map((tool: { name?: string }) => tool.name ?? "");
    const marker = /PROPOSE-([a-z]+)/u.exec(input)?.[1];
    const done = (body.input ?? []).some(
      (item: { type?: string }) => item.type === "function_call_output",
    );
    if (marker && !done && names.includes("openclaw")) {
      toolNames = names;
      const theme = `Synthetic theme for ${marker}. ` + "Calm, concise, sample text only. ".repeat(20);
      const item = {
        type: "function_call",
        name: "openclaw",
        id: `fc_${marker}`,
        call_id: `call_${marker}`,
        arguments: JSON.stringify({
          message: `config set agents.entries.ops.identity.theme ${JSON.stringify(theme.trim())}`,
        }),
      };
      writeOpenAiResponsesSse(response, [
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
        {
          type: "response.function_call_arguments.delta",
          output_index: 0,
          item_id: item.id,
          delta: item.arguments,
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: `r_${marker}`,
            status: "completed",
            output: [item],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]);
      return;
    }
    if (marker) toolNames = names;
    writeOpenAiResponsesText(response, {
      text: "Synthetic reply.",
      messageId: `m_${Date.now()}`,
      responseId: `r_${Date.now()}`,
    });
  })().catch((error) => {
    console.error("[upstream]", error);
    response.writeHead(500).end();
  });
});

const suite = createControlUiE2eSuite({
  name: `PR 222262 proof ${stage} ${scope}`,
  startServerBeforeBrowser: true,
  async startServer() {
    const lease = await reserveTestPortListener({ offsets: [0], createListener: () => upstream });
    instance = await createOpenClawTestInstance({
      name: "approval-return-proof",
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
      config: stampConfigWriteMetadata(
        {
          gateway: { controlUi: { enabled: true, basePath: BASE } },
          update: { checkOnStart: false },
          cron: { enabled: false },
          session: { scope },
          tools: { profile: "full", codeMode: false, toolSearch: false, openclaw: { autoApproveChanges: false } },
          agents: {
            defaults: { model: "proof/scripted", modelPolicy: { allow: ["proof/*"] } },
            entries: { main: {}, ops: { identity: { name: "Ops" } } },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              proof: {
                api: "openai-responses",
                apiKey: "synthetic-key",
                baseUrl: `http://127.0.0.1:${lease.claim.port}/v1`,
                models: [
                  {
                    id: "scripted",
                    name: "Scripted model",
                    reasoning: false,
                    input: ["text"],
                    contextWindow: 131072,
                    maxTokens: 4096,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  },
                ],
              },
            },
          },
          plugins: { allow: [] },
        },
        "2026.11.3",
        {},
      ),
    });
    const close = async () => {
      try {
        await instance.cleanup();
      } finally {
        upstream.closeAllConnections();
        await lease.releaseListener();
        await lease.claim.release();
      }
    };
    try {
      await instance.startGateway();
    } catch (error) {
      await close();
      throw error;
    }
    return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
  },
});

const url = (pathname: string) => new URL(pathname, suite.server.baseUrl).href;
const rpc = <T = unknown>(page: Page, method: string, params: Record<string, unknown>) =>
  evaluateControlUiContext(
    page,
    (app, input) => app.gateway.snapshot.client!.request<T>(input.method, input.params),
    { method, params },
  );
const shot = (page: Page, name: string) =>
  page.screenshot({ path: path.join(out, `${stage}-${name}.png`), animations: "disabled" });
const reviewLink = (page: Page) =>
  page.locator(".chat-inline-approval, .agent-chat__mobile-approval").getByRole("link", { name: "Review change" }).first();
const footer = (page: Page) => page.locator(".approval-page__back-link");
const terminal = (page: Page) => page.locator(".approval-page__terminal");
const at = (page: Page) => new URL(page.url()).pathname;

async function openChat(page: Page, chat: string) {
  await page.goto(url(chat));
  await waitForControlUiGatewayReady(page);
}
async function pendingReview(page: Page) {
  await page.getByRole("button", { name: "Allow once", exact: true }).waitFor();
  await page.waitForTimeout(300);
}
/** Reviews from `chat`, follows Return while pending, reviews again, allows, follows Return. */
async function roundTrip(page: Page, name: string, chat: string) {
  const row: Record<string, unknown> = { openedFrom: chat };
  report[name] = row;
  await openChat(page, chat);
  await reviewLink(page).waitFor({ timeout: 60_000 }).catch(async (error) => {
    await shot(page, `${name}-FAILED`);
    report.toolNames = toolNames;
    save();
    throw error;
  });
  await shot(page, `${name}-chat`);
  await reviewLink(page).click();
  await pendingReview(page);
  row.sameTab = page.context().pages().length;
  row.reviewText = (await page.locator(".approval-page__content").innerText()).slice(0, 900);
  row.pendingLabel = await footer(page).innerText();
  await shot(page, `${name}-pending`);
  await footer(page).click();
  await waitForControlUiGatewayReady(page);
  row.pendingLandedOn = at(page);
  await openChat(page, chat);
  await reviewLink(page).click();
  await pendingReview(page);
  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await terminal(page).waitFor();
  row.resolvedText = await terminal(page).innerText();
  row.resolvedFooterLinks = await footer(page).count();
  await shot(page, `${name}-resolved`);
  const link = stage === "after" ? terminal(page).getByRole("link") : footer(page);
  await link.click();
  await waitForControlUiGatewayReady(page);
  row.resolvedLandedOn = at(page);
  await shot(page, `${name}-returned`);
  save();
  if (stage === "after") {
    expect(row).toMatchObject({
      sameTab: 1,
      pendingLabel: "Return to conversation",
      pendingLandedOn: chat,
      resolvedText: "Return to conversation",
      resolvedFooterLinks: 0,
      resolvedLandedOn: chat,
    });
  } else {
    expect(row).toMatchObject({
      pendingLabel: "Open OpenClaw",
      resolvedText: "You can close this page.",
    });
  }
}

async function propose(page: Page, marker: string, params: Record<string, unknown>) {
  await rpc(page, "chat.send", {
    message: `PROPOSE-${marker} synthetic configuration change`,
    idempotencyKey: `proof-${marker}`,
    ...params,
  });
}

/** Counts every shift, including those Chrome excludes after input, on load, navigation and late data. */
async function layout(context: BrowserContext, chat: string) {
  const rows: unknown[] = [];
  report.layout = rows;
  for (const width of [400, 820, 1280]) {
    for (const mode of ["load", "late-data", "navigation"] as const) {
      const page = await context.newPage();
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        const shifts: unknown[] = [];
        Object.assign(window, { proofShifts: shifts });
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as unknown as {
            value: number;
            hadRecentInput: boolean;
            sources: { node?: Node; previousRect: DOMRect; currentRect: DOMRect }[];
          }[]) {
            shifts.push({
              value: entry.value,
              hadRecentInput: entry.hadRecentInput,
              sources: entry.sources.map((source) => ({
                node:
                  source.node instanceof Element
                    ? source.node.className || source.node.tagName
                    : `#text ${source.node?.textContent?.slice(0, 40)}`,
                from: [source.previousRect.x, source.previousRect.y, source.previousRect.width],
                to: [source.currentRect.x, source.currentRect.y, source.currentRect.width],
              })),
            });
          }
        }).observe({ type: "layout-shift", buffered: true });
      });
      let held = 0;
      if (mode === "late-data") {
        await page.routeWebSocket(/.*/u, (socket) => {
          const server = socket.connectToServer();
          const ids = new Set<string>();
          socket.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (frame.method === "approval.get") ids.add(frame.id);
            server.send(message);
          });
          server.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (ids.delete(frame.id)) {
              held += 1;
              setTimeout(() => socket.send(message), 1_200);
              return;
            }
            socket.send(message);
          });
        });
      }
      await openChat(page, chat);
      await reviewLink(page).waitFor();
      const href = await reviewLink(page).getAttribute("href");
      if (mode === "navigation") await reviewLink(page).click();
      else await page.goto(url(mode === "load" ? href! : href!.split("?")[0]!));
      await pendingReview(page);
      await page.waitForTimeout(500);
      const shifts = (await page.evaluate(
        () => (window as unknown as { proofShifts: { value: number }[] }).proofShifts,
      )) as { value: number }[];
      rows.push({
        width,
        mode,
        heldLookups: held,
        cls: shifts.reduce((sum, shift) => sum + shift.value, 0),
        shifts,
      });
      await page.close();
    }
  }
  save();
}

suite.define(() => {
  it("returns to the launching conversation", { timeout: 240_000 }, async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page, context }) => {
        await pairControlUiPage(page, async (args) => {
          const result = await instance.cli(args);
          expect(result.code, result.stderr).toBe(0);
          return result.stdout;
        });
        if (scope === "global") {
          await propose(page, "global", { sessionKey: "global", agentId: "ops" });
          await roundTrip(page, "global", `${BASE}/chat/ops`);
          return;
        }
        for (const [key, parentSessionKey] of [
          ["agent:ops:work", undefined],
          ["agent:ops:parent", undefined],
          ["agent:ops:child", "agent:ops:parent"],
        ] as const) {
          await rpc(page, "sessions.create", {
            key,
            agentId: "ops",
            label: `Synthetic ${key.split(":")[2]}`,
            ...(parentSessionKey ? { parentSessionKey } : {}),
          });
        }
        await propose(page, "direct", { sessionKey: "agent:ops:work" });
        await openChat(page, `${BASE}/chat/ops/work`);
        await reviewLink(page).waitFor({ timeout: 60_000 });
        await layout(context, `${BASE}/chat/ops/work`);
        await roundTrip(page, "direct", `${BASE}/chat/ops/work`);
        await propose(page, "ancestor", { sessionKey: "agent:ops:child" });
        await roundTrip(page, "ancestor", `${BASE}/chat/ops/parent`);

        const requested = await rpc<{ id: string }>(page, "plugin.approval.request", {
          title: "Synthetic request without a conversation",
          description: "No session is recorded for this approval.",
          twoPhase: true,
          timeoutMs: 120_000,
        });
        await page.goto(url(`${BASE}/approve/${encodeURIComponent(requested.id)}`));
        await pendingReview(page);
        const row: Record<string, unknown> = {
          pendingLabel: await footer(page).innerText(),
          pendingHref: await footer(page).getAttribute("href"),
        };
        await shot(page, "sessionless-pending");
        await page.getByRole("button", { name: "Allow once", exact: true }).click();
        await terminal(page).waitFor();
        row.resolvedText = await terminal(page).innerText();
        row.resolvedHref = await footer(page).getAttribute("href");
        await shot(page, "sessionless-resolved");
        report.sessionless = row;
        save();
        expect(row).toEqual({
          pendingLabel: "Open OpenClaw",
          pendingHref: `${BASE}/chat`,
          resolvedText: "You can close this page.",
          resolvedHref: `${BASE}/chat`,
        });
      },
    );
  });
});
