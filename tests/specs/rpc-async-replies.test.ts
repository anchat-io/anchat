/**
 * Every function the rpc-router may send off with function_invoke_async can
 * answer on the socket.
 *
 * The router runs every op but those it keeps in their place on the socket
 * asynchronously (serverless/rpc-router `runsInOrder`): the handler inherits the connection
 * and answers through oramahost's acks, which go to ws_send only once the
 * router's `__reply_id` has been captured — by ReadStdin, or by
 * CaptureAsyncReply in a handler that takes no input. A handler that answers
 * before capturing it, or that writes to stdout itself, answers into nothing:
 * the client waits out its timeout. That is what rolled back async-by-default
 * This holds every client-callable function to it, read from
 * the code: a function added tomorrow is held too.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SERVERLESS = join(__dirname, "..", "..", "serverless");

/** The functions a client reaches through the router: not internal, not raw HTTP. */
function clientCallable(): { name: string; main: string; source: string; yaml: string }[] {
  return readdirSync(SERVERLESS)
    .filter(name => name !== "rpc-router")
    .filter(name => existsSync(join(SERVERLESS, name, "function.yaml")))
    .filter(name => existsSync(join(SERVERLESS, name, "function.go")))
    .map(name => ({
      name,
      yaml: readFileSync(join(SERVERLESS, name, "function.yaml"), "utf8"),
      source: readFileSync(join(SERVERLESS, name, "function.go"), "utf8"),
    }))
    .filter(
      f => !/^internal:\s*true\b/m.test(f.yaml) && !/^raw_http_response:\s*true\b/m.test(f.yaml),
    )
    .map(({ name, source, yaml }) => ({
      name,
      source,
      yaml,
      main: source.slice(source.indexOf("func main()")),
    }));
}

/**
 * What `main` does before it learns the reply id: every statement but a
 * declaration of the input it reads. Helpers that answer themselves
 * (RequireFinishedCaller, RequireActiveDevice, …) are statements too — their
 * answer before the capture goes to stdout.
 */
function beforeCapture(main: string): string[] {
  const body = main.slice(main.indexOf("{") + 1);
  return body
    .slice(0, captureAt(body))
    .split("\n")
    .map(line => line.replace(/\/\/.*$/, "").trim())
    .filter(line => line !== "" && line !== "if !" && line !== "if")
    .filter(line => !/^var \w+ ([\w.]+|struct\{\})$/.test(line));
}

/** The ops the router keeps in their place on the socket, as function names. */
function runsInOrder(): string[] {
  const router = readFileSync(join(SERVERLESS, "rpc-router", "function.go"), "utf8");
  const block = router.slice(router.indexOf("var runsInOrder = map[string]bool{"));
  const map = block.slice(0, block.indexOf("\n}"));
  return Array.from(map.matchAll(/"([a-z.-]+)":\s*true/g), m => m[1].replace(/\./g, "-"));
}

/** The gateway's bound on one async invocation (hostfunctions `asyncInvokeTimeout`). */
const ASYNC_INVOKE_TIMEOUT_S = 30;

/** Where a function first learns the reply id, or -1. */
function captureAt(main: string): number {
  const at = [main.indexOf("oh.ReadStdin("), main.indexOf("oh.CaptureAsyncReply()")].filter(
    i => i >= 0,
  );
  return at.length > 0 ? Math.min(...at) : -1;
}

describe("a function sent off asynchronously answers on the socket", () => {
  const functions = clientCallable();

  it("covers the functions a client calls", () => {
    // A filter that matched nothing would pass every assertion below.
    expect(functions.length).toBeGreaterThan(100);
    expect(functions.map(f => f.name)).toEqual(
      expect.arrayContaining(["message-create", "conversation-sync-summary", "storage-usage"]),
    );
  });

  it.each(clientCallable().map(f => [f.name, f] as const))(
    "%s learns the reply id first, before anything that could answer",
    (_name, f) => {
      // MUTATION: a helper that refuses on its own (RequireFinishedCaller)
      // before ReadStdin — its refusal goes to stdout (link-preview).
      expect(beforeCapture(f.main)).toEqual([]);
    },
  );

  it("an op whose function may run past the async bound stays in its place on the socket", () => {
    const inline = runsInOrder();
    expect(inline).toEqual(expect.arrayContaining(["roster-publish", "reaction-add"]));
    const long = clientCallable()
      .filter(f => Number(/^timeout:\s*(\d+)/m.exec(f.yaml)?.[1] ?? 0) > ASYNC_INVOKE_TIMEOUT_S)
      .map(f => f.name);
    expect(long.length).toBeGreaterThan(0);
    // MUTATION: one left to the async path — the gateway cuts it at 30 s and
    // the client hears nothing.
    expect(inline).toEqual(expect.arrayContaining(long));
  });

  it.each(clientCallable().map(f => [f.name, f] as const))(
    "%s learns the reply id before its first answer",
    (_name, f) => {
      const capture = captureAt(f.main);
      // MUTATION: an input-less handler without CaptureAsyncReply — its answer
      // goes to stdout and the client times out.
      expect(capture).toBeGreaterThanOrEqual(0);
      const firstAnswer = f.main.search(/oh\.(Ack\w*|BeginWrite)\(/);
      // MUTATION: a refusal sent before ReadStdin (an auth check first) —
      // answered into nothing.
      if (firstAnswer >= 0) expect(firstAnswer).toBeGreaterThan(capture);
    },
  );

  it.each(clientCallable().map(f => [f.name, f] as const))(
    "%s answers only through the acks, never to stdout itself",
    (_name, f) => {
      expect(f.source).not.toMatch(/\bos\.Stdout\b|\bfmt\.Print/);
    },
  );
});
