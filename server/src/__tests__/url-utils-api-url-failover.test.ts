import { describe, expect, it } from "vitest";
import { retargetApiUrlAfterPortFailover } from "../url-utils.js";

describe("retargetApiUrlAfterPortFailover", () => {
  it("retargets a loopback override stranded on the busy port", () => {
    // The regression this closes: :3100 was taken by another Paperclip checkout,
    // we bound :3101, and agents were still handed :3100.
    expect(retargetApiUrlAfterPortFailover("http://localhost:3100", 3100, 3101)).toBe(
      "http://localhost:3101/",
    );
    expect(retargetApiUrlAfterPortFailover("http://127.0.0.1:3100", 3100, 3101)).toBe(
      "http://127.0.0.1:3101/",
    );
    expect(retargetApiUrlAfterPortFailover("http://[::1]:3100", 3100, 3101)).toBe(
      "http://[::1]:3101/",
    );
  });

  it("leaves the override alone when no failover happened", () => {
    expect(retargetApiUrlAfterPortFailover("http://localhost:3100", 3100, 3100)).toBe(
      "http://localhost:3100",
    );
  });

  it("leaves an override naming some other port alone", () => {
    // A deliberate indirection (proxy, tunnel, published address) is not ours to move.
    expect(retargetApiUrlAfterPortFailover("http://localhost:8080", 3100, 3101)).toBe(
      "http://localhost:8080",
    );
  });

  it("leaves non-loopback overrides alone (BRO-1558)", () => {
    expect(
      retargetApiUrlAfterPortFailover("https://box.tailnet.ts.net:3100", 3100, 3101),
    ).toBe("https://box.tailnet.ts.net:3100");
  });

  it("passes through portless, empty, and unparseable values", () => {
    expect(retargetApiUrlAfterPortFailover("https://paperclip.example.com", 3100, 3101)).toBe(
      "https://paperclip.example.com",
    );
    expect(retargetApiUrlAfterPortFailover(undefined, 3100, 3101)).toBeUndefined();
    expect(retargetApiUrlAfterPortFailover("not a url", 3100, 3101)).toBe("not a url");
  });
});
