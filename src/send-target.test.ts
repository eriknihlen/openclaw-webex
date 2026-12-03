import { describe, expect, it } from "vitest";
import { resolveMessageTarget } from "./send";

const ROOM = Buffer.from("ciscospark://us/ROOM/b0c080a0-ea5d-11f1-be04-f1e45ce310b6").toString("base64").replace(/=+$/, "");
const PERSON = Buffer.from("ciscospark://us/PEOPLE/229ed4bd-a32f-4be8-80eb-f0098944d634").toString("base64").replace(/=+$/, "");

describe("resolveMessageTarget", () => {
  it("drops core's channel prefix: webex:<room> is the room (a hook's wake is addressed so)", () => {
    expect(resolveMessageTarget(`webex:${ROOM}`)).toEqual({ roomId: ROOM });
    expect(resolveMessageTarget(`WEBEX:${PERSON}`)).toEqual({ toPersonId: PERSON });
    expect(resolveMessageTarget("webex:ada@example.net")).toEqual({ toPersonEmail: "ada@example.net" });
  });

  it("takes plain ids and emails as before", () => {
    expect(resolveMessageTarget(ROOM)).toEqual({ roomId: ROOM });
    expect(resolveMessageTarget(PERSON)).toEqual({ toPersonId: PERSON });
    expect(resolveMessageTarget("ada@example.net")).toEqual({ toPersonEmail: "ada@example.net" });
  });
});
