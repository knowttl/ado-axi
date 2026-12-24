import { afterEach, describe, expect, it, vi } from "vitest";
import { safeAudit } from "../src/lib/audit.js";
import { truncate } from "../src/lib/format.js";
import {
  assertPlainRoute, assertSecretResultAllowed, cut, hideRawJson, hideSecretText, HIDDEN_TEXT, isSecretField, normalizeRoute,
  present, REDACTED, redactOwnText, registerOwnSecret, resetSecretState, SECRETS_HIDDEN,
} from "../src/lib/secrets.js";

// Module state stays inside this file: only the secrets registered here are known.
afterEach(() => {
  vi.unstubAllEnvs();
  resetSecretState();
});

let seed = 20261224;
const random = (limit: number): number => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % limit;
};
const pick = <T>(items: readonly T[]): T => items[random(items.length)]!;

// The forms the tool must hide, built independently of src/lib/secrets.ts.
function referenceForms(secret: string): { text: string; encoded: boolean }[] {
  const forms = [{ text: secret, encoded: false }, { text: JSON.stringify(secret).slice(1, -1), encoded: false },
    { text: encodeURIComponent(secret), encoded: true }];
  if (secret.length >= 8) {
    const bytes = Buffer.from(secret);
    const exact = bytes.toString("base64").replace(/=+$/, "");
    forms.push({ text: exact, encoded: false }, { text: exact.replaceAll("+", "-").replaceAll("/", "_"), encoded: false });
    for (const offset of [0, 1, 2]) {
      const core = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64")
        .slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
      forms.push({ text: core, encoded: false }, { text: core.replaceAll("+", "-").replaceAll("/", "_"), encoded: false });
    }
  }
  return forms;
}
// A simple reference: one regex, longest form first, where only escape digits of the encoded form ignore case.
function reference(secrets: readonly string[]): (text: string) => string {
  const forms = secrets.flatMap(referenceForms).sort((a, b) => b.text.length - a.text.length);
  const source = forms.map(({ text, encoded }) => {
    let out = "";
    for (let at = 0; at < text.length; at++) {
      const escape = encoded && text[at] === "%" && /^[0-9A-F]{2}$/.test(text.slice(at + 1, at + 3));
      if (!escape) {
        out += text[at]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        continue;
      }
      out += "%" + [...text.slice(at + 1, at + 3)].map((digit) => (/[A-F]/.test(digit) ? `[${digit}${digit.toLowerCase()}]` : digit)).join("");
      at += 2;
    }
    return out;
  });
  const pattern = new RegExp(source.join("|"), "g");
  return (text) => text.replace(pattern, REDACTED);
}
const anyCase = (text: string): string => text.replace(/%[0-9A-F]{2}/g, (escape) =>
  [...escape].map((char) => (random(2) ? char.toLowerCase() : char)).join(""));

describe("the tool's own credential", () => {
  // At offset 1 its base64 holds + and /, so base64url differs from base64.
  const secret = "syn?>~thetic/key+";
  // A plain form with a literal %ab, which only an exact match may hide.
  const literal = "lit%abcdefgh";
  registerOwnSecret(secret);
  registerOwnSecret(literal);
  const cores = [secret, literal].flatMap(referenceForms).map(({ text }) => text);

  it("has a base64 form with + and / at some offset", () => {
    expect(cores.some((form) => form.includes("+")) && cores.some((form) => form.includes("/"))).toBe(true);
  });

  it("is hidden right after a percent prefix, plain, base64 and with escapes in any case", () => {
    const upper = encodeURIComponent(secret);
    const mixed = upper.replace(/%([0-9A-F])([0-9A-F])/g, (_escape, high: string, low: string, at: number) =>
      (at % 2 ? `%${high}${low.toLowerCase()}` : `%${high.toLowerCase()}${low}`));
    const base64 = Buffer.from(secret).toString("base64").replace(/=+$/, "");
    const forms = [secret, upper, upper.toLowerCase(), mixed, base64, base64.replaceAll("+", "-").replaceAll("/", "_")];
    const failures: string[] = [];
    for (const prefix of ["", "%", "%2", "%2f", "%%", "100%a"]) {
      for (const form of forms) {
        const output = redactOwnText(`${prefix}${form} tail`);
        if (output !== `${prefix}${REDACTED} tail`) failures.push(`${prefix}${form} -> ${output}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("matches a simple reference on random text", () => {
    const expected = reference([secret, literal]);
    const pieces = [...cores, "lit%ABcdefgh", "lit%aBcdefgh", "%", "%2", "%2f", "%%", "100%a", "a", "Z", "+", "/", "-", "_", "=", " ", "?", "~", "%3F", "%3f", "%7E"];
    for (let round = 0; round < 5_000; round++) {
      let text = "";
      for (let part = 0, parts = 1 + random(8); part < parts; part++) text += anyCase(pick(pieces));
      expect(redactOwnText(text), JSON.stringify(text)).toBe(expected(text));
    }
  });

  it("does not ignore the case of anything but its own escapes", () => {
    expect(redactOwnText(secret.toUpperCase())).toBe(secret.toUpperCase());
    expect(redactOwnText(encodeURIComponent(secret).replace("syn", "SYN"))).toContain("SYN");
    expect(redactOwnText("lit%ABcdefgh lit%abcdefgh")).toBe(`lit%ABcdefgh ${REDACTED}`);
  });
});

// Matches that overlap print one mark, and matches that only touch keep one each.
function unionReference(secrets: readonly string[], text: string): string {
  const forms = secrets.flatMap(referenceForms).filter((form) => form.text);
  const at = (position: number, form: { text: string; encoded: boolean }) => [...form.text].every((wanted, index) => {
    const found = text[position + index];
    const digit = form.encoded && /[A-F]/.test(wanted) && (form.text[index - 1] === "%" || form.text[index - 2] === "%");
    return found === wanted || (digit && found === wanted.toLowerCase());
  });
  const groups: [number, number][] = [];
  for (let position = 0; position < text.length; position++) {
    for (const form of forms) {
      if (position + form.text.length > text.length || !at(position, form)) continue;
      const last = groups.at(-1);
      if (last && position < last[1]) last[1] = Math.max(last[1], position + form.text.length);
      else groups.push([position, position + form.text.length]);
    }
  }
  let output = "", cursor = 0;
  for (const [from, to] of groups) { output += `${text.slice(cursor, from)}${REDACTED}`; cursor = to; }
  return output + text.slice(cursor);
}

describe("two own secrets where one starts, ends or contains the other", () => {
  it("leave no part of either", () => {
    const registered = ["syn?>~thetic/key+", "lit%abcdefgh"];
    const word = (length: number) => Array.from({ length }, () => pick([..."ab/?!S3+= %~"])).join("");
    const failures: string[] = [];
    for (let round = 0; round < 80; round++) {
      const long = `syn${word(6 + random(10))}`;
      const start = random(long.length - 4);
      const lead = word(3);
      const short = pick([long.slice(0, 4 + random(long.length - 4)), long.slice(start, start + 4 + random(6)), `${lead}${long.slice(0, 4)}`]);
      registerOwnSecret(long);
      registerOwnSecret(short);
      registered.push(long, short);
      for (const body of [long, `${lead}${long}`]) {
        for (const form of referenceForms(body).slice(0, referenceForms(long).length)) {
          for (const prefix of ["", "%", "%2", "%2f", "%%", "100%a"]) {
            const text = `${prefix}${anyCase(form.text)} tail`;
            const output = redactOwnText(text);
            const expected = unionReference(registered, text);
            if (output !== expected) failures.push(`${JSON.stringify([long, short, text])} ${output} ${expected}`);
          }
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
  }, 60_000);
});

describe("cut", () => {
  it("never splits *** or a hidden mark", () => {
    const pieces = ["a", "bc", " ", REDACTED, HIDDEN_TEXT, "\n"];
    for (let round = 0; round < 2_000; round++) {
      let text = "";
      for (let part = 0, parts = 1 + random(10); part < parts; part++) text += pick(pieces);
      const printed = text.split(HIDDEN_TEXT).join(REDACTED);
      for (let limit = 0; limit <= printed.length; limit++) {
        const kept = cut(text, limit);
        expect(text.startsWith(kept)).toBe(true);
        const shown = kept.split(HIDDEN_TEXT).join(REDACTED);
        expect(shown.length).toBeLessThanOrEqual(limit);
        expect(/^(?:[^*]|\*\*\*)*$/.test(shown), JSON.stringify({ text, limit, shown })).toBe(true);
      }
    }
  });
});

describe("hiding before a cut", () => {
  const jwt = `eyJ${"a".repeat(20)}.${"b".repeat(30)}.${"c".repeat(20)}`;

  it("truncate hides a JWT before it cuts, so no part of it is printed", () => {
    const text = present(truncate(`${"x".repeat(1190)} ${jwt} tail`, 1200).text, true) as string;
    expect(text).not.toContain("eyJ");
    expect(text).not.toContain("bbbb");
  });

  it("safeAudit hides before it cuts at 1200 characters", () => {
    const audit = safeAudit({ description: `${"x".repeat(1170)} https://user:synthetic-audit-pass@host/x` }, { flags: {}, positionals: [] });
    expect(JSON.stringify(present(audit, true))).not.toContain("synthetic-audit");
  });
});

describe("field names", () => {
  it.each(["authToken", "oauthToken", "clientAuthToken", "githubToken", "npmToken", "csrfToken", "signingKey", "basicAuth",
    "X-Auth-Token", "basicAuthHeader", "accessTokenValue", "userPassword", "userSecret", "userCredentials", "userApiKey", "userCertificate",
    "issuerCertificate"])("%s holds a secret", (name) => {
    expect(isSecretField(name)).toBe(true);
  });
  it.each(["continuationToken", "token", "cookiePolicy", "passwordPolicy", "authorizationScope", "isSecret", "hasPassword",
    "useCredentials", "requiresSecret", "allowSecrets", "enableAuthToken", "credentialType", "authorizationId"])("%s stays readable", (name) => {
    expect(isSecretField(name)).toBe(false);
  });
});

describe("text secrets", () => {
  it.each([
    ["a quoted Authorization header", 'Authorization: "Bearer synthetic-quoted-token"'],
    ["YAML at the start of a line", "deploy:\n  password: synthetic-yaml-pass\n"],
    ["a single-quoted assignment", "password='synthetic quoted pass'"],
    ["a double-quoted assignment", 'password="synthetic quoted pass"'],
    ["a password with @ in user information", "https://user:synthetic@pass@host.example/x"],
    ["user information inside an assignment", "password=https://u:p@host/synthetic-real"],
    ["a JWT followed by more of the value", `apiKey=eyJ${"a".repeat(20)}.${"b".repeat(10)}.${"c".repeat(10)}!synthetic-real`],
  ])("hides %s", (_name, text) => {
    const output = present(hideSecretText(text), true) as string;
    expect(output).not.toMatch(/synthetic|pass@/);
  });

  it.each([
    ['Authorization: Digest username="alice", response="synthetic-digest"'],
    ["authorization: Digest username=a, response=synthetic-digest"],
    ["authorization: AWS4-HMAC-SHA256 Credential=x/y, SignedHeaders=host, Signature=synthetic-signature"],
    ['Authorization: "Bearer foo synthetic-extra"'],
    ["authorization: 'Basic dXNlcjpwYXNz synthetic-extra'"],
    ['{"authorization": "Digest username=\\"a\\", response=\\"synthetic-digest\\"", broken'],
    ['Authorization: Digest username="a>b", response="synthetic-digest"'],
    ["Authorization: Digest username=<alice>, response=synthetic-digest"],
    ['Authorization: OAuth realm="x>y", oauth_signature="synthetic-sig"'],
    ["Authorization: SharedKey account:synthetic-signature"],
    ['authorization: basic "synthetic-in-quotes"'],
    ["Authorization: Bearer\u00a0synthetic"],
    [`Authorization:${" ".repeat(20)}Digest username=a, response=synthetic`],
  ])("hides the whole Authorization value in %s", (text) => {
    expect(present(hideSecretText(text), true)).not.toMatch(/synthetic|dXNl|foo/);
  });

  it("hides text joined to variable references anywhere, for every scheme and quote", () => {
    const references = ["$(a)", "${{a}}", "${{ env.P }}", "${{ a }}${{ b }}", "$(user):${{ pass }}"];
    const failures: string[] = [];
    for (const scheme of ["", "Basic ", "Bearer ", "Negotiate ", "NTLM ", "token ", "Digest ", "OAuth ", "SharedKey "]) {
      for (const reference of references) {
        for (const value of [`${reference}synthetic`, `synthetic${reference}`, `synthetic${reference}synthetic`, `${reference}:synthetic${reference}`]) {
          for (const [open, close] of [["", ""], ['"', '"'], ["'", "'"]]) {
            const output = present(hideSecretText(`Authorization: ${open}${scheme}${value}${close}\nnext`), true) as string;
            if (/synthetic|\}\}/.test(output) || !output.endsWith("\nnext")) failures.push(`${open}${scheme}${value} -> ${output}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("stays fast on a megabyte of unclosed references and headers", () => {
    for (const part of ["${{", "${{x", "Authorization: ${{ ", "Authorization: Bearer ${{a"]) {
      const text = `Authorization: Bearer ${part.repeat(Math.ceil(1_000_000 / part.length))}`;
      const start = performance.now();
      hideSecretText(text);
      expect(performance.now() - start, part).toBeLessThan(2_000);
    }
  });

  it("reads on after an Authorization value", () => {
    expect(present(hideSecretText("curl -H 'Authorization: Bearer synthetic' https://host/x\nnext line"), true))
      .toBe("curl -H 'Authorization: Bearer ***' https://host/x\nnext line");
    expect(present(hideSecretText('Authorization: "Digest a=synthetic" kept'), true)).toBe('Authorization: "Digest ***" kept');
    expect(present(hideSecretText("Authorization: OAuth a=synthetic, b=c\nnext line"), true)).toBe("Authorization: OAuth ***\nnext line");
  });

  it("leaves exact placeholders, empty values and variable references alone and adds no notice", () => {
    for (const text of ['password=""', "password: null", "password: ''", '"password": ""', "password: $(MY_PASSWORD)", "password=$(DB_PASS)",
      "  password: ${{ parameters.password }}", "Authorization: $(HEADER)", "Authorization: Digest ${{ parameters.auth }}", "Authorization: Bearer $(TOKEN)", "password=***", '"password": "***"', "  password: ***", "Authorization: ***", "https://***@host/x"]) {
      const output = present({ text: hideSecretText(text) }, true) as Record<string, unknown>;
      expect(output, text).toEqual({ text });
    }
  });
});

describe("raw routes", () => {
  it("resolves .. and backslashes before the token-route gate", () => {
    expect(normalizeRoute("_apis/wit/%252e%252e/tokens/pats")).toBe("_apis/tokens/pats");
    expect(normalizeRoute("_apis\\tokens\\pats")).toBe("_apis/tokens/pats");
    expect(() => assertSecretResultAllowed({}, "POST", "_apis/wit/%252e%252e/tokens/pats")).toThrow(/must not contain/);
    expect(() => assertSecretResultAllowed({}, "POST", "_apis/tokens%2520/pats.json")).toThrow(/new secret/);
  });

  it.each(["_apis/wit/../tokens", "_apis/wit/%2e%2e/tokens", "_apis/wit/%252e%252e/tokens", "_apis\\tokens", "_apis%5Ctokens"])(
    "refuses %s before it is sent", (path) => {
      expect(() => assertPlainRoute(path)).toThrow(/must not contain/);
    });

  const deep = (text: string, rounds: number): string => {
    for (let round = 0; round < rounds; round++) text = text.replaceAll("%", "%25");
    return text;
  };
  it.each([
    ["an invalid escape", "_apis/wit/%252e%252e/tokens/pats/%25ZZ"],
    ["an incomplete UTF-8 escape", "_apis/wit/%252e%252e/tokens/pats/%25c0"],
    ["an encoded #", "_apis/wit/%2523/%252e%252e/%252e%252e/tokens/pats"],
    ["an encoded ?", "_apis/wit/%253f/%252e%252e/%252e%252e/tokens/pats"],
    ["ten rounds of encoding", deep("_apis/wit/%2e%2e/tokens/pats", 10)],
  ])("sees .. and the token route behind %s", (_name, path) => {
    expect(() => assertPlainRoute(path)).toThrow(/must not contain/);
    expect(() => assertSecretResultAllowed({}, "POST", path)).toThrow(/must not contain/);
  });

  it.each(["", "/", "%20/", "%2520/", "%09/", "%c2%a0/", ".%2523/", ".%3f/", ".%3bfoo/", "./"].map((blank) => [blank]))(
    "refuses .. after the segment %j in a write that showSecrets off guards, also in a hosted run", (blank) => {
      vi.stubEnv("ADO_AXI_HOSTED", "1");
      const profile = { configPath: "synthetic", showSecrets: false };
      for (const path of [`_apis/${blank}%252e%252e/tokens/pats`, `_apis/delegatedauthorization/${blank}../sessiontokens`]) {
        expect(() => assertSecretResultAllowed(profile, "POST", path), path).toThrow(/must not contain/);
        expect(() => assertSecretResultAllowed({}, "POST", path), "hosted without the setting").not.toThrow();
      }
    });

  it("keeps a blank or dotted segment for a following ..", () => {
    for (const blank of ["%2520", "%c2%a0", ".%2523", ".%3bfoo"]) expect(normalizeRoute(`_apis/${blank}/%252e%252e/tokens/pats`), blank).toBe("_apis/tokens/pats");
    expect(normalizeRoute("_apis//./tokens/%20/pats")).toBe("_apis/tokens/pats");
  });

  it("accepts a plain path, a literal percent sign and an encoded build folder", () => {
    for (const path of ["_apis/wit/workitems/1..2", "_apis/git/repositories/100%25done", "_apis/build/folders/%5CTeam%5CCI"]) {
      expect(() => assertPlainRoute(path), path).not.toThrow();
    }
    expect(() => assertPlainRoute("_apis/build/folders/%5CTeam%5C%252e%252e")).toThrow(/must not contain/);
  });
});

describe("raw JSON", () => {
  it("keeps variable references readable and hides everything else under a secret name", () => {
    const text = '{"password":"$(MY_PASS)","apiKey":"${{ parameters.key }}"}';
    expect(present({ text: hideRawJson(text) }, true)).toEqual({ text });
    expect(present(hideRawJson('{"password":"$(MY_PASS)synthetic","secret":"x $(A)"}'), true)).toBe('{"password":"***","secret":"***"}');
  });
});

describe("notice", () => {
  it("appears when a real value was hidden", () => {
    expect((present({ password: "synthetic", help: [] }, true) as Record<string, unknown>).help).toEqual([SECRETS_HIDDEN]);
  });

  it.each([null, "", {}, []].map((value) => [value]))("does not appear for the empty value %j", (value) => {
    const output = { password: value, variable: { name: "x", isSecret: true, value }, help: [] };
    expect(present(output, true)).toEqual(output);
    const audit = safeAudit({ password: value, variable: { isSecret: true, value } }, { flags: {}, positionals: [] });
    expect(present(audit, true)).toEqual({ password: REDACTED, variable: { isSecret: true, value: REDACTED } });
  });

  it.each([0, 7, false, true, { a: 1 }, ["x"]].map((value) => [value]))("appears for the hidden value %j", (value) => {
    expect(present({ password: value, help: [] }, true)).toEqual({ password: REDACTED, help: [SECRETS_HIDDEN] });
  });
});
