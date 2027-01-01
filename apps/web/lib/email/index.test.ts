import { afterEach, describe, expect, it, vi } from "vitest";

// Mutable stand-in for the validated env, so each test can toggle RESEND_API_KEY.
const envState = vi.hoisted(() => ({ RESEND_API_KEY: undefined as string | undefined }));
vi.mock("@/lib/env", () => ({ env: envState }));

import { sendEmail } from "./index";

afterEach(() => {
  envState.RESEND_API_KEY = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sendEmail", () => {
  it("uses the console provider (never calls out) when no key is set", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await sendEmail({ to: "a@b.com", subject: "s", html: "<p>h</p>" });
    expect(r.ok).toBe(true);
    expect(r.provider).toBe("console");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts to Resend with the attachment (base64 + content_type) when a key is set", async () => {
    envState.RESEND_API_KEY = "re_test";
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ id: "em_1" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const r = await sendEmail({
      to: "parent@example.com",
      subject: "Receipt",
      html: "<p>h</p>",
      attachments: [
        { filename: "Receipt-1.pdf", content: "QkFTRTY0", contentType: "application/pdf" },
      ],
    });

    expect(r).toMatchObject({ ok: true, provider: "resend", id: "em_1" });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer re_test");
    const body = JSON.parse(init.body as string);
    expect(body.attachments).toEqual([
      { filename: "Receipt-1.pdf", content: "QkFTRTY0", content_type: "application/pdf" },
    ]);
    expect(body.from).toContain("omnischools.gh");
  });

  it("omits the attachments key entirely when none are given", async () => {
    envState.RESEND_API_KEY = "re_test";
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ id: "em_2" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await sendEmail({ to: "a@b.com", subject: "s", html: "<p>h</p>" });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).not.toHaveProperty("attachments");
  });

  it("returns ok:false on a non-2xx Resend response", async () => {
    envState.RESEND_API_KEY = "re_test";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 422 })));
    const r = await sendEmail({ to: "a@b.com", subject: "s", html: "<p>h</p>" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("422");
  });
});
