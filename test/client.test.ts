import { afterEach, describe, expect, it, vi } from "vitest";
import { buildUrl, request, requestList } from "../src/lib/client.js";
import { clearCredentialCache } from "../src/lib/auth.js";
import type { ResolvedProfile } from "../src/lib/config.js";

afterEach(() => {
  vi.unstubAllGlobals();
  clearCredentialCache();
  delete process.env.EXAMPLE_PAT;
});

const profile: ResolvedProfile = {
  name: "test",
  org: "example-org",
  auth: "pat",
  patEnv: "EXAMPLE_PAT",
  project: "Example Project",
  source: "config",
};

describe("response parsing", () => {
  it.each([
    ["<html>private gateway details</html>", "text/html"],
    ["private proxy details", "text/plain"],
    ['{"private":', "application/json"],
  ])("rejects invalid JSON without exposing the body: %s", async (body, contentType) => {
    process.env.EXAMPLE_PAT = "secret";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {
      status: 200,
      headers: { "content-type": contentType },
    })));

    await expect(requestList(profile, { path: "_apis/projects" })).rejects.toMatchObject({
      code: "RESPONSE_INVALID",
      message: `invalid JSON response from Azure DevOps (HTTP 200; content-type: ${contentType})`,
      suggestions: ["Check whether a proxy or gateway is returning a non-JSON response"],
    });
  });

  it("preserves explicitly requested raw text and empty successful responses", async () => {
    process.env.EXAMPLE_PAT = "secret";
    const body = "plain text log";
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(body, { headers: { "content-type": "text/plain" } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 })));

    await expect(request(profile, { path: "_apis/build/builds/1/logs/1", raw: true })).resolves.toBe(body);
    await expect(request(profile, { path: "_apis/example", method: "DELETE" })).resolves.toBeUndefined();
  });

  it.each([{}, { raw: true }, { binaryMaxBytes: 1024 }])("keeps fixed-route sign-in pages as authentication errors with %j", async (options) => {
    process.env.EXAMPLE_PAT = "secret";
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("<title>Azure DevOps Services | Sign In</title>", {
        headers: { "content-type": "text/html" },
      }))
      .mockResolvedValueOnce(Response.json({ authenticatedUser: { descriptor: "Microsoft.IdentityModel.Claims.ClaimsIdentity;example-user" } })));

    await expect(request(profile, { path: "_apis/projects", ...options })).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
  });

  it("preserves JSON, raw logs, and binary content that quote the sign-in title", async () => {
    process.env.EXAMPLE_PAT = "secret";
    const content = "<title>Azure DevOps Services | Sign In</title>";
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ content }))
      .mockResolvedValueOnce(new Response(content, { headers: { "content-type": "text/plain" } }))
      .mockResolvedValueOnce(new Response(new TextEncoder().encode(content), { headers: { "content-type": "application/octet-stream" } }));
    vi.stubGlobal("fetch", fetch);

    await expect(request(profile, { path: "_apis/wiki/wikis/docs/pages" })).resolves.toEqual({ content });
    await expect(request(profile, { path: "_apis/build/builds/1/logs/1", raw: true })).resolves.toBe(content);
    await expect(request(profile, { path: "_apis/wit/attachments/1", binaryMaxBytes: 1024 }))
      .resolves.toEqual(Buffer.from(content));
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("unknown API paths (#22)", () => {
  const signInPage = '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">\n'
    + '<html lang="en-US"><head><title>\n Azure DevOps Services | Sign In\n</title></head></html>';

  function serveSignInExceptCredentialCheck(): void {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.startsWith("https://dev.azure.com/example-org/_apis/connectionData?")
      ? Response.json({ authenticatedUser: { descriptor: "Microsoft.IdentityModel.Claims.ClaimsIdentity;example-user" } })
      : new Response(signInPage, { headers: { "content-type": "text/html" } })));
  }

  it.each(["pipelines", "_apis/nope/nothing"])("reports a sign-in page for %s as NOT_FOUND when the credential works", async (path) => {
    process.env.EXAMPLE_PAT = "secret";
    serveSignInExceptCredentialCheck();

    await expect(request(profile, { path, project: profile.project, classifyUnknownPath: true })).rejects.toMatchObject({
      code: "NOT_FOUND",
      suggestions: expect.arrayContaining([expect.stringContaining("paths start with _apis/")]),
    });
  });

  it.each([
    ["pipelines", signInPage],
    ["_apis/nope/nothing", "Route does not exist"],
  ])("reports a 404 for %s as NOT_FOUND with the _apis/ hint", async (path, body) => {
    process.env.EXAMPLE_PAT = "secret";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 404 })));

    await expect(request(profile, { path, project: profile.project, classifyUnknownPath: true })).rejects.toMatchObject({
      code: "NOT_FOUND",
      suggestions: expect.arrayContaining([expect.stringContaining("paths start with _apis/")]),
    });
  });

  it("keeps project guidance when Azure identifies a missing project", async () => {
    process.env.EXAMPLE_PAT = "secret";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      message: "TF200016: The following project does not exist: Example Project.",
    }, { status: 404 })));

    await expect(request(profile, { path: "_apis/pipelines", project: profile.project })).rejects.toMatchObject({
      code: "NOT_FOUND",
      suggestions: expect.arrayContaining([expect.stringContaining("Project 'Example Project' was not found")]),
    });
  });

  it.each([
    [401, "AUTH_REQUIRED"],
    [403, "FORBIDDEN"],
    [404, "NOT_FOUND"],
  ])("uses HTTP %i even with a sign-in body", async (status, code) => {
    process.env.EXAMPLE_PAT = "secret";
    const fetch = vi.fn(async () => new Response(signInPage, { status, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetch);

    await expect(request(profile, { path: "pipelines", classifyUnknownPath: true })).rejects.toMatchObject({ code });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps resource guidance without the _apis/ hint when Azure reports a missing resource on a known route", async () => {
    process.env.EXAMPLE_PAT = "secret";
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      message: "TF401232: Work item 42 is not available.",
      typeKey: "WorkItemUnauthorizedAccessException",
    }, { status: 404 })));

    const error = await request(profile, { path: "_apis/wit/workitems/42" }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "NOT_FOUND",
      suggestions: expect.arrayContaining(["Check the org, project, id, and repository name"]),
    });
    expect((error as { suggestions: string[] }).suggestions)
      .not.toContainEqual(expect.stringContaining("paths start with _apis/"));
  });

  it("keeps binary download failures as API_ERROR", async () => {
    process.env.EXAMPLE_PAT = "secret";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));

    await expect(request(profile, { path: "_apis/wit/attachments/1", binaryMaxBytes: 1024 }))
      .rejects.toMatchObject({ code: "API_ERROR", message: "attachment download failed (HTTP 404)" });
  });

  it.each([
    "System:PublicAccess",
    "System:PublicAccess;aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  ])("keeps AUTH_REQUIRED for the anonymous identity %s", async (descriptor) => {
    process.env.EXAMPLE_PAT = "secret";
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(signInPage, { headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(Response.json({ authenticatedUser: { descriptor } })));

    await expect(request(profile, { path: "pipelines", project: profile.project, classifyUnknownPath: true })).rejects.toMatchObject({
      code: "AUTH_REQUIRED",
    });
  });

  it.each([
    "_apis/connectionData",
    "/_apis/connectionData?api-version=7.1-preview",
    "_apis/%63onnectiondata/",
  ])("does not probe again when the request already targets %s", async (path) => {
    process.env.EXAMPLE_PAT = "secret";
    const fetch = vi.fn(async () => new Response(signInPage, { headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetch);

    await expect(request(profile, { path, classifyUnknownPath: true })).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves cancellation during the credential probe", async () => {
    process.env.EXAMPLE_PAT = "secret";
    const controller = new AbortController();
    const reason = new Error("credential probe cancelled");
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(signInPage, { headers: { "content-type": "text/html" } }))
      .mockImplementationOnce(async (_url: string, options: RequestInit) => {
        expect(options.signal).toBe(controller.signal);
        controller.abort(reason);
        options.signal?.throwIfAborted();
      }));

    await expect(request(profile, { path: "pipelines", classifyUnknownPath: true, signal: controller.signal }))
      .rejects.toBe(reason);
  });
});

describe("request cancellation", () => {
  it("rejects pre-aborted requests before checking credentials or fetching", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort();

    await expect(request(profile, { path: "_apis/projects", signal: controller.signal }))
      .rejects.toBe(controller.signal.reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not start a fetch when aborted during credential resolution", async () => {
    process.env.EXAMPLE_PAT = "secret";
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const pending = request(profile, { path: "_apis/projects", signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves ordinary network and authentication errors with a live signal", async () => {
    process.env.EXAMPLE_PAT = "secret";
    const controller = new AbortController();
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetch);

    await expect(request(profile, { path: "_apis/projects", signal: controller.signal }))
      .rejects.toMatchObject({ code: "NETWORK_ERROR", suggestions: expect.arrayContaining(["connection reset"]) });
    await expect(request(profile, { path: "_apis/projects", signal: controller.signal }))
      .rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });
});

describe("buildUrl", () => {
  it("builds an org-level url with the default api-version", () => {
    expect(buildUrl(profile, { path: "_apis/projects" })).toBe(
      "https://dev.azure.com/example-org/_apis/projects?api-version=7.1",
    );
  });

  it("encodes the project segment", () => {
    expect(buildUrl(profile, { path: "_apis/git/repositories", project: profile.project })).toBe(
      "https://dev.azure.com/example-org/Example%20Project/_apis/git/repositories?api-version=7.1",
    );
  });

  it("keeps an explicit api-version in the query", () => {
    expect(
      buildUrl(profile, { path: "_apis/wit/comments", query: { "api-version": "7.1-preview.4" } }),
    ).toMatch(/api-version=7.1-preview.4$/);
  });

  it("supports alternate hosts", () => {
    expect(buildUrl(profile, { path: "_apis/identities", host: "vssps" })).toMatch(
      /^https:\/\/vssps\.dev\.azure\.com\/example-org\//,
    );
  });

  it("drops undefined query values", () => {
    const url = buildUrl(profile, { path: "_apis/build/builds", query: { $top: 5, branchName: undefined } });
    expect(url).toContain("%24top=5");
    expect(url).not.toContain("branchName");
  });

  it("rejects absolute URLs and path traversal before credentials or network access", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const path of ["https://dev.azure.com/other-org/_apis/projects", "../other-org/_apis/projects"]) {
      await expect(request(profile, { path })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("allows encoded build-folder paths while rejecting backslashes elsewhere and folder traversal", () => {
    expect(buildUrl(profile, { path: "_apis/build/folders/%5CTeam%5CCI" })).toBe(
      "https://dev.azure.com/example-org/_apis/build/folders/%5CTeam%5CCI?api-version=7.1",
    );
    expect(() => buildUrl(profile, { path: "_apis/git/repositories/%5CTeam" }))
      .toThrow("API paths must not contain backslashes or dot segments");
    expect(() => buildUrl(profile, { path: "_apis/build/folders/%5CTeam%5C..%5COther" }))
      .toThrow("API paths must not contain backslashes or dot segments");
  });

  it("translates HTTP 409 into a structured conflict", async () => {
    process.env.EXAMPLE_PAT = "secret";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ message: "Ref changed" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    })));
    await expect(request(profile, { path: "_apis/git/repositories/Repo/refs" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Ref changed",
      suggestions: expect.arrayContaining([expect.stringContaining("concurrently")]),
    });
  });
});
