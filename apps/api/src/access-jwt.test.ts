import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyAccessJwt } from "./access-jwt.js";

const AUD = "test-audience";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

let keyPair: CryptoKeyPair;

beforeAll(async () => {
  keyPair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function signToken(team: string): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const body = `${encode({ alg: "RS256", kid: "k1" })}.${encode({ aud: AUD, iss: `https://${team}`, exp, email: "Ann@Example.com" })}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(body));
  return `${body}.${Buffer.from(signature).toString("base64url")}`;
}

async function certsResponse(): Promise<Response> {
  const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  return Response.json({ keys: [{ ...jwk, kid: "k1" }] });
}

describe("verifyAccessJwt signing keys", () => {
  it("verifies a request even when an earlier request's key fetch never settles", async () => {
    const team = "abandoned.example.com";
    const token = await signToken(team);
    // A request that ends mid-fetch leaves its promise pending for good.
    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockImplementation(certsResponse);
    vi.stubGlobal("fetch", fetchMock);

    void verifyAccessJwt(token, team, AUD);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    await expect(verifyAccessJwt(token, team, AUD)).resolves.toMatchObject({ email: "ann@example.com" });
  }, 2000);

  it("reuses the cached keys once one request has fetched them", async () => {
    const team = "cached.example.com";
    const token = await signToken(team);
    const fetchMock = vi.fn(certsResponse);
    vi.stubGlobal("fetch", fetchMock);

    await verifyAccessJwt(token, team, AUD);
    await verifyAccessJwt(token, team, AUD);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
