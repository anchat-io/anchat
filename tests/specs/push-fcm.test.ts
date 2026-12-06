/**
 * push-fcm-lib — the FCM credential a namespace's gateway holds is the
 * operator's service account, and belongs to the Firebase project of the build
 * it serves, named on the command line (scripts/push-fcm.mjs).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

interface Body {
  type: string;
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
}
const lib: {
  SECRET_NAME: string;
  SENT_FIELDS: string[];
  PROJECT_ID: RegExp;
  fcmCredential(
    env: Record<string, string | undefined>,
    projectId: string | undefined,
  ): { problems: string[]; body: Body | null };
  storedProblems(answer: unknown, body: Body): string[];
} = require("../../scripts/push-fcm-lib.cjs");

// The build's project, as --firebase-project names it.
const PROJECT = "example-project";
const KEY =
  "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n";
const file = (over: Record<string, unknown> = {}) => ({
  type: "service_account",
  project_id: PROJECT,
  private_key_id: "0123456789abcdef",
  private_key: KEY,
  client_email: `orama-push@${PROJECT}.iam.gserviceaccount.com`,
  client_id: "109308467414948370359",
  token_uri: "https://oauth2.googleapis.com/token",
  ...over,
});
const env = (over: Record<string, unknown> = {}) => ({
  [lib.SECRET_NAME]: JSON.stringify(file(over)),
});

describe("the FCM credential to send", () => {
  it("is the five fields the gateway uses, and nothing else of the key file", () => {
    const { problems, body } = lib.fcmCredential(env(), PROJECT);
    expect(problems).toEqual([]);
    // MUTATION: the whole file sent — the gateway is handed a token_uri and ids it must ignore.
    expect(Object.keys(body!).sort()).toEqual([...lib.SENT_FIELDS].sort());
    expect(body!.private_key).toBe(KEY);
  });

  it("refuses a key of another Firebase project", () => {
    const { problems, body } = lib.fcmCredential(
      env({
        project_id: "other-project",
        client_email: "orama-push@other-project.iam.gserviceaccount.com",
      }),
      PROJECT,
    );
    // MUTATION: sent anyway — Google refuses every token of the build (SENDER_ID_MISMATCH).
    expect(body).toBeNull();
    expect(problems).toContain(`project_id is other-project, the build is in ${PROJECT}`);
  });

  it("refuses Firebase's own admin account: the push key is the account that can only send", () => {
    const { problems, body } = lib.fcmCredential(
      env({ client_email: `firebase-adminsdk-fbsvc@${PROJECT}.iam.gserviceaccount.com` }),
      PROJECT,
    );
    expect(body).toBeNull();
    expect(problems.join("\n")).toContain(`not orama-push@${PROJECT}.iam.gserviceaccount.com`);
  });

  it("names what is missing, and never quotes the key", () => {
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{}, "FCM_SERVICE_ACCOUNT_JSON is missing or empty"],
      [{ [lib.SECRET_NAME]: `{"private_key":"${KEY.slice(0, 40)}` }, "is not JSON"],
      [{ [lib.SECRET_NAME]: "[]" }, "is not a JSON object"],
      [env({ private_key: "" }), "private_key is missing or empty in the key file"],
      [env({ type: "authorized_user" }), "type is not service_account"],
      [env({ private_key: "not a pem" }), "private_key is not a PEM private key"],
    ];
    for (const [e, want] of cases) {
      const { problems, body } = lib.fcmCredential(e, PROJECT);
      expect(body).toBeNull();
      expect(problems.join("\n")).toContain(want);
      // MUTATION: the parser's message passed on — it quotes the text around the fault.
      expect(problems.join("\n")).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
      expect(problems.join("\n")).not.toContain("BEGIN PRIVATE KEY");
    }
  });

  it("needs the Firebase project named, and a project id that is one", () => {
    // MUTATION: a default project — a fork's credential is judged against ours.
    for (const id of [undefined, "", "Example", "ab", "example-", "1example"]) {
      expect(lib.fcmCredential(env(), id)).toEqual({
        problems: ["--firebase-project <id> is required: the Play build's Firebase project id"],
        body: null,
      });
    }
  });
});

describe("what the gateway holds, read back", () => {
  const body = lib.fcmCredential(env(), PROJECT).body!;
  const held = (over: Record<string, unknown> = {}) => ({
    redacted: {
      project_id: body.project_id,
      client_email: body.client_email,
      private_key_id: body.private_key_id,
      has_private_key: true,
      ...over,
    },
  });

  it("is exactly what was sent", () => {
    expect(lib.storedProblems(held(), body)).toEqual([]);
  });

  it("names each difference", () => {
    // MUTATION: the PUT's 200 taken as proof — an older key stays in use, said by nobody.
    expect(lib.storedProblems(held({ private_key_id: "older" }), body)).toEqual([
      `the gateway holds private_key_id older, sent ${body.private_key_id}`,
    ]);
    expect(lib.storedProblems(held({ has_private_key: false }), body)).toEqual([
      "the gateway holds no private key",
    ]);
    expect(lib.storedProblems({}, body)).toHaveLength(4);
  });
});

describe("the script", () => {
  const script = readFileSync(join(ROOT, "scripts", "push-fcm.mjs"), "utf8");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };

  it("has one generic alias, which names no target and no project", () => {
    // MUTATION: an alias that binds a network, a namespace or a Firebase project —
    // a stranger's run would act on ours.
    expect(pkg.scripts["push:fcm"]).toBe("node scripts/with-deployment.mjs push-fcm.mjs");
    expect(Object.keys(pkg.scripts).filter(k => k.startsWith("push:fcm:"))).toEqual([]);
    expect(script).toContain('argv.indexOf("--firebase-project")');
  });

  it("checks the target again before the write, and reads back after it", () => {
    const recheck = script.indexOf("recheckTarget(target");
    const put = script.indexOf('gatewayCall("PUT"');
    const get = script.indexOf('gatewayCall("GET"');
    expect(recheck).toBeGreaterThan(-1);
    expect(put).toBeGreaterThan(recheck);
    expect(get).toBeGreaterThan(put);
  });

  it("never prints the body it sends", () => {
    // MUTATION: `console.log(body)` — the private key in the terminal and its scrollback.
    expect(script).not.toMatch(/console\.(log|error)\((?:[^()]*,\s*)?body\s*[,)]/);
    // The one thing printed of it is `shown(body)`: three identifiers Firebase shows in its console.
    expect(script.match(/\bbody\b/g)).toHaveLength(5);
    expect(script).not.toMatch(/JSON\.stringify\(body\)/);
  });
});
