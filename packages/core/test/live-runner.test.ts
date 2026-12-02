import { afterAll, describe, expect, test } from "bun:test";
import { noul, type TypeSafeClientConfig } from "@typesafe-ai/sdk";
import { bufferedFetch, createLiveJevRunner } from "../src/client.ts";

const server = Bun.serve({
  port: 0,
  fetch(req: Request): Response {
    const path = new URL(req.url).pathname;
    if (path === "/old") return Response.redirect(`${origin}/v1/systemone`, 302);
    if (path === "/empty") return new Response(null, { status: 204 });
    return Response.json(
      { model: "jev-1.14.0", answers: { ok: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 12, output_tokens: 3 } },
      { headers: { "x-request-id": "req_local" } },
    );
  },
});

const origin: string = server.url.origin;

afterAll(() => {
  server.stop(true);
});

describe("live runner transport on Bun", () => {
  test("a successful response parses instead of failing with a used body", async () => {
    const runner = createLiveJevRunner({ apiKey: "local-test", baseURL: server.url.origin, compression: false });
    const outcome = await runner.evaluate({ state: { x: 1 }, questions: { ok: noul("ok?") } } as never);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.meta.inputTokens).toBe(12);
      expect(outcome.meta.model).toBe("jev-1.14.0");
    }
  });

  test("buffered responses survive a reader lock on the original and can be cloned", async () => {
    const res = await bufferedFetch(server.url.origin);
    expect(res.body).toBeNull();
    const clone = res.clone();
    expect(clone.body).toBeNull();
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBe("req_local");
    expect(((await res.json()) as { model: string }).model).toBe("jev-1.14.0");
    expect(((await clone.json()) as { model: string }).model).toBe("jev-1.14.0");
  });

  test("an explicit fetch: undefined still gets the buffered fetch", async () => {
    const config = { apiKey: "local-test", baseURL: origin, compression: false, fetch: undefined } as unknown as TypeSafeClientConfig;
    const outcome = await createLiveJevRunner(config).evaluate({ state: { x: 1 }, questions: { ok: noul("ok?") } } as never);
    expect(outcome.ok ? null : outcome.error).toBeNull();
  });

  test("a caller-supplied fetch still wins", async () => {
    let calls = 0;
    const counting = async (input: string, init?: RequestInit) => {
      calls++;
      return bufferedFetch(input, init);
    };
    const outcome = await createLiveJevRunner({ apiKey: "local-test", baseURL: origin, compression: false, fetch: counting }).evaluate({
      state: { x: 1 },
      questions: { ok: noul("ok?") },
    } as never);
    expect(outcome.ok).toBe(true);
    expect(calls).toBe(1);
  });

  test("buffered responses keep url and redirected, on clones too", async () => {
    const res = await bufferedFetch(`${origin}/old`);
    expect(res.redirected).toBe(true);
    expect(res.url).toBe(`${origin}/v1/systemone`);
    expect(res.clone().url).toBe(`${origin}/v1/systemone`);
    expect(res.clone().redirected).toBe(true);
  });

  test("null-body statuses stay bodiless", async () => {
    const res = await bufferedFetch(`${origin}/empty`);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });

  test("an explicit fetch: undefined still gets the Bun body fix, and url survives", async () => {
    let port = 0;
    const server = Bun.serve({
      port: 0,
      fetch: (req: Request): Response =>
        new URL(req.url).pathname === "/old"
          ? Response.redirect(`http://127.0.0.1:${port}/v1/systemone`, 302)
          : Response.json({ model: "m", answers: { d: { type: "noul", noul: 0.2 } }, usage: { input_tokens: 1, output_tokens: 1 } }),
    });
    port = server.port ?? 0;
    try {
      const config = { apiKey: "k", baseURL: `http://127.0.0.1:${port}`, fetch: undefined, retry: { maxRetries: 0 } } as unknown as TypeSafeClientConfig;
      const outcome = await createLiveJevRunner(config).evaluate({
        state: { a: 1 },
        questions: { d: noul("q", { true: "yes", false: "no" }) },
      });
      expect(outcome.ok ? null : outcome.error).toBeNull();
      const { bufferedFetch } = await import("@goodhunch/core");
      const res = await bufferedFetch(`http://127.0.0.1:${server.port}/old`);
      expect(res.redirected).toBe(true);
      expect(res.url).toBe(`http://127.0.0.1:${server.port}/v1/systemone`);
    } finally {
      server.stop(true);
    }
  });
});
