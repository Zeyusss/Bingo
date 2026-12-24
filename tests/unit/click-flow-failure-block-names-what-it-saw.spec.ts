// A browser-flow red must say which of two things happened, not merge them into one sentence.
//
// Flow 18 failed twice in the last 25 ui-e2e runs - master `4b1241fa` and PR branch `d5ac7899` -
// and both annotations read "the admin console opened no log socket at ws://localhost:8080/logs"
// beside the page's own line "[LogViewer] WebSocket error: url=ws://localhost:8080/logs
// readyState=3". Those two sentences cannot both be true, and the first one is a claim about the
// gateway the flow cannot make: all it knows is which websocket events reached it. The failure block
// now carries every socket the flow saw and a bounded console tail, and the assertion says what it
// observed.
//
// Read from the source rather than driven: `click-flows.mjs` runs its flows when imported, so a case
// that imported it would launch a browser and a database instead of testing the report. What is
// pinned here is the wiring and the wording - that the block receives and prints both lists, that
// both are bounded, and that the sentence no longer claims what the gateway did.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(__dirname, "../../tests/ui/click-flows.mjs"), "utf8");

describe("the browser-flow failure block", () => {
  it("prints the sockets the flow saw and a console tail, not only the last line", () => {
    expect(source).toContain("console tail (last ${consoleTail.length})");
    expect(source).toContain("websocket events the flow saw (last ${sockets.length})");
    // The block takes both, and the caller passes both: a parameter nobody fills is the shape that
    // reads as fixed and prints "(none)" for ever.
    expect(source).toMatch(/failureBlock = \(\{ index, name, error, page, lastSaid, consoleTail = \[\], sockets = \[\], responses = \[\], droppedResponses = 0, cookies = \[\]/);
    expect(source).toMatch(/failureBlock\(\{ index, name, error: e, page, lastSaid, consoleTail: said, sockets, responses, droppedResponses, cookies, sessionReads, pageStore, probe, screenshot \}\)/);
  });

  it("bounds both, so a failure cannot bury the assertion it explains", () => {
    expect(source).toMatch(/const SAID_KEEP = \d+;/);
    expect(source).toMatch(/const SOCKETS_KEEP = \d+;/);
    // Every push bounded, not one bound somewhere: the console handler and the page-error handler
    // both append, and a case that only greps for the bound line stays green while one of them grows
    // without limit.
    expect(source.match(/said\.push\(/g) ?? []).toHaveLength(2);
    expect(source.match(/if \(said\.length > SAID_KEEP\) said\.shift\(\);/g) ?? []).toHaveLength(2);
    expect(source.match(/sockets\.push\(/g) ?? []).toHaveLength(1);
    expect(source.match(/if \(sockets\.length > SOCKETS_KEEP\) sockets\.shift\(\);/g) ?? []).toHaveLength(1);
    expect(source).toContain('`  console tail (last ${consoleTail.length}): ${consoleTail.length ? consoleTail.join(" | ") : "(nothing logged)"}`.slice(0, 900)');
    expect(source).toContain('`  websocket events the flow saw (last ${sockets.length}): ${sockets.length ? sockets.join(", ") : "(none)"}`.slice(0, 600)');
  });

  it("records the sockets per flow, from the page the flow drives", () => {
    // In `flow()`, beside the console listener, so every flow gets it rather than the one that broke.
    const flowBody = source.slice(source.indexOf("const flow = async"), source.indexOf("// next dev compiles a page"));
    expect(flowBody).toContain('page.on("websocket"');
    expect(flowBody).toContain('page.on("console"');
  });

  it("says what the flow observed instead of what the page did", () => {
    expect(source).toContain("the flow saw no websocket event for ${LOG_SOCKET} within 90s");
    expect(source).toContain("not a claim about the gateway");
    // The sentence that contradicted the console line it was printed beside.
    expect(source).not.toContain("the admin console opened no log socket");
  });

  it("probes on failure only, in its own guard, so a probe that throws cannot replace the report", () => {
    expect(source).toContain("const flow = async (name, browser, fn, onFailure = null) => {");
    const flowBody = source.slice(source.indexOf("const flow = async"), source.indexOf("// next dev compiles a page"));
    // One call site, and it is inside the catch: a probe on a passing run would measure the gateway
    // twenty-five times a night for nothing.
    expect(flowBody.match(/await onFailure\(page\)/g) ?? []).toHaveLength(1);
    expect(flowBody.indexOf("await onFailure(page)")).toBeGreaterThan(flowBody.indexOf("} catch (e) {"));
    // Wrapped: a throw here is a line in the report, not a replacement for it.
    expect(flowBody).toMatch(/try \{\s*probe = await onFailure\(page\);\s*\} catch \(probeError\) \{/);
    expect(flowBody).toContain("the probe itself failed:");
    // Printed only when one was made, so every other flow's block is unchanged.
    expect(source).toContain("...(probe === null ? [] : [`  probe: ${String(probe).slice(0, 400)}`]),");
  });

  it("asks for the probe on the flow that needs it, and says which question it answers", () => {
    // The probe answers whether the gateway serves the path now; it cannot say the socket the page
    // built was the one probed. Both facts are in the source beside it, because a reader who
    // over-reads this one will close the wrong row.
    expect(source).toContain("handshake to ${LOG_SOCKET} at failure time:");
    expect(source).toContain("gateway serve this path now");
    expect(source).toContain("does not answer");
  });


  it("prints the failed requests too, and says how many the tail dropped", () => {
    // A flow that dies on a button two steps after the request that broke it keeps the twelve
    // nearest the failure, so the block has to say what it did not show rather than imply it saw
    // everything.
    expect(source).toContain("failed requests (last ${responses.length}");
    expect(source).toContain("earlier 4xx not shown");
    expect(source).toMatch(/const RESPONSES_KEEP = \d+;/);
    expect(source.match(/responses\.push\(/g) ?? []).toHaveLength(1);
    expect(source).toContain("droppedResponses += 1;");
  });

  it("cannot change how the run dies, because the whole handler is inside its own guard", () => {
    // `res.request()` can throw when the response's request is not retrievable, and a throw inside a
    // `page.on` callback surfaces on the page's event emitter and takes the process down differently
    // from the failure it was written to explain. So every line is inside the guard, the synchronous
    // reads included, and the body read carries its own catch.
    const handler = source.slice(source.indexOf('page.on("response"'), source.indexOf("try {\n    await fn(page);"));
    // Comment lines are removed before anything is counted. The guard's own comment explains that
    // "`res.request()` can throw", and a name mentioned in prose is not a read that can throw.
    const code = handler
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    const tryAt = code.indexOf("try {");
    expect(tryAt).toBeGreaterThan(-1);
    expect(code).toContain("} catch {");
    // Exactly once, and inside the guard. A search from the `try`'s index proves an occurrence after
    // it and says nothing about one before: a read duplicated above the `try` passed this case while
    // doing the thing the case exists to forbid. Counting reds on both mistakes - a move out of the
    // guard and a copy above it - and a copy is the likelier of the two, because nobody moves a read
    // out deliberately and people add a second one while debugging and leave it.
    for (const line of ["res.status()", "res.request()", "request.resourceType()", "res.frame()", "request.headers()", "res.url()", "responses.push(", "sessionReads.push("]) {
      const at = [];
      for (let i = code.indexOf(line); i !== -1; i = code.indexOf(line, i + 1)) at.push(i);
      // At least one, and none of them before the guard. A search from the `try`'s index proves an
      // occurrence after it and says nothing about one before, which is how a read duplicated above
      // the `try` stayed green while doing the thing this case forbids. `res.status()` legitimately
      // appears twice inside the guard, so the rule is "no occurrence before it", not "exactly one".
      expect({ name: line, before: at.filter((i) => i < tryAt) }).toEqual({ name: line, before: [] });
      expect({ name: line, seen: at.length > 0 }).toEqual({ name: line, seen: true });
    }
    expect(code).toContain(".catch(() => {});");
  });

  it("reads the request's kind nowhere above the handler, so a copy outside the slice cannot ride along", () => {
    // The case above proves every read sits inside the handler's own guard, but its slice STARTS at
    // `page.on("response"` - so a copy placed above that line is outside the slice and passes. The
    // reviewer's first mutation did exactly that and the suite stayed green, which is the gap here.
    //
    // This half reads the whole file instead, and asks a different question: is every occurrence of
    // the read inside the handler at all. Duplicates inside the handler stay legal - the guard's own
    // arms legitimately read the same thing more than once - so the rule is "none outside it".
    //
    // The handler's extent is both ends: `page.on("response"` opens it and the first two-space
    // `});` after it closes it. Anchoring the end on the flow's outer `try` instead leaves the gap
    // between the handler's close and that `try` - where a copy landed when this was first written -
    // outside the window but inside the file.
    //
    // There is no legitimate read outside the handler to accommodate: the read can throw, so it
    // belongs inside a try that answers for it. Above the flow's outer `try` it is outside every
    // try; between that `try` and the handler's own it is inside a try answering a different
    // question. Neither is a refactor worth a hole in the guard.
    const handlerAt = source.indexOf('page.on("response"');
    const handlerEndsAt = source.indexOf("\n  });", handlerAt);
    expect(handlerAt).toBeGreaterThan(-1);
    expect(handlerEndsAt).toBeGreaterThan(handlerAt);
    const occurrences = [...source.matchAll(/request\.resourceType\(\)/g)].map((match) => match.index ?? -1);
    expect(occurrences.length).toBeGreaterThan(0);
    expect(occurrences.filter((at) => at < handlerAt || at > handlerEndsAt)).toEqual([]);
  });

  it("says what kind of request failed and whether it came from the main frame", () => {
    // The cart-button red held three valid cookies and sent none, and the block could not say
    // whether that was a server-side fetch during the render or a client request on a path that
    // does not carry credentials - two bugs in two files. These two fields are what separate them.
    expect(source).toContain("request.resourceType()");
    expect(source).toContain("res.frame() === page.mainFrame()");
    expect(source).toContain("${kind}, ${from}, ${carried}");
    // Presence only. A cookie value is a session token and the annotation is published, so the block
    // says whether one was attached and never what it was. What this holds, exactly: the read
    // appears once in the file and only as the condition of the ternary that chooses the word, so it
    // is never bound to a variable, passed as an argument or interpolated - bind-then-print is how a
    // value actually escapes, and it needs a second occurrence. A negative match on one spelling
    // would have blocked `request.headers()["cookie"])` and nothing else.
    expect(source).toContain('"cookie sent: yes"');
    expect(source).toContain('"cookie sent: no"');
    expect(source).toContain('"cookie sent: unknown"');
    const cookieReads = source.split('request.headers()["cookie"]').length - 1;
    expect(cookieReads).toBe(1);
    const readAt = source.indexOf('request.headers()["cookie"]');
    expect(source.slice(readAt, readAt + 120)).toMatch(/^request\.headers\(\)\["cookie"\]\s*\?/);
  });

  it("records the failed requests per flow, from the page the flow drives", () => {
    const flowBody = source.slice(source.indexOf("const flow = async"), source.indexOf("// next dev compiles a page"));
    expect(flowBody).toContain('page.on("response"');
  });


  it("names the cookies the context held, and never a value", () => {
    // A cookie value is a session token, and an annotation is published while an artifact is kept:
    // printing one would leak a credential to explain a red. The attributes are what decide whether
    // the failing request could have carried a session at all.
    expect(source).toContain("cookies the context held (${cookies.length})");
    expect(source).toContain("values withheld deliberately");
    expect(source).toContain("page.context().cookies()");
    // The formatting moved to `tests/ui/cookie-attrs.js` so a case can drive it; what stays here is
    // that the block maps the context's cookies through it and never formats one inline.
    expect(source).toContain("cookies = (await page.context().cookies()).map(describeCookie);");
  });

  it("prints the session read's own answer, because two of the three gates print the same thing without it", () => {
    // The pair this separates: "no owner" and "a session read still pending". The header renders its
    // login link whenever `user` is falsy, and `user` is falsy while the read is pending - so those
    // two gates looked identical, and `signInLink` alone could not tell them apart. The tail keeps
    // failures only, so a 200 on the read left no trace at all.
    expect(source).toContain("session read (${SESSION_READ_PATH}):");
    expect(source).toContain("no response in this flow - the read never completed (pending) or never fired");
    expect(source).toContain("s before the failure");
    // Recorded before the failure filter, which is the whole point: a success is the fact that was
    // missing, and a record written after `status() < 400` would keep only the 401.
    const handler = source.slice(source.indexOf('page.on("response"'), source.indexOf("try {\n    await fn(page);"));
    expect(handler.indexOf("sessionReads.push(")).toBeLessThan(handler.indexOf("if (res.status() < 400) return;"));
    // Bounded, like the tail it sits beside.
    expect(source).toMatch(/const SESSION_READS_KEEP = \d+;/);
    expect(source).toContain("if (sessionReads.length > SESSION_READS_KEEP) sessionReads.shift();");
  });

  it("asks the header's own link whether the page is signed out, not any link on the page", () => {
    // The side cart renders its own <Link href="/login"> in its signed-out state, on the same page,
    // so a document-wide query answered for the cart's panel and read as the header's answer.
    expect(source).toContain("Login\\s*\\/\\s*Register");
    expect(source).not.toContain('document.querySelector(\'a[href="/login"]\')');
  });

  it("reads the page's own store at the failure, so a missing cart button names its gate", () => {
    // The cart button renders on three gates - an owner, a finished session read, a non-empty cart -
    // and a block that prints only traffic and cookies cannot say which one was shut: a missing
    // button read as "the flow's premise is wrong" when it can equally be a page with no session.
    expect(source).toContain("page store at the failure:");
    expect(source).toContain('window.localStorage.getItem("store-storage")');
    expect(source).toContain("[...document.querySelectorAll('a[href=\"/login\"]')]");
    expect(source).toContain('cartOwnerId ${pageStore.cartOwnerId ?? "none"}');
    expect(source).toContain("isLoadingCart ${pageStore.isLoadingCart}");
    expect(source).toContain("a sign-in link on screen:");
    // Once, in the catch, inside its own guard: a store read on a passing flow measures nothing, and
    // a page that has already crashed must not replace the report with its own error.
    const flowBody = source.slice(source.indexOf("const flow = async"), source.indexOf("// next dev compiles a page"));
    expect(flowBody.match(/page\.evaluate\(/g) ?? []).toHaveLength(1);
    expect(flowBody.indexOf("pageStore = await page.evaluate(")).toBeGreaterThan(flowBody.indexOf("} catch (e) {"));
    expect(flowBody).toMatch(/try \{\s*pageStore = await page\.evaluate\(\(\) => \{/);
    // The failure text lives in the block's template, not in the catch: what the catch carries is the
    // error object the block renders.
    expect(source).toContain("the read failed: ${pageStore.error}");
    expect(flowBody).toContain("pageStore = { error: String(storeError?.message || storeError)");
  });

  it("prints none of it on a passing flow", () => {
    // One call site, and it is inside the catch: the block is the failure report, not a log line per
    // flow. The definition is `const failureBlock = ({`, which has no paren after the name.
    expect(source.match(/failureBlock\(/g) ?? []).toHaveLength(1);
    expect(source.indexOf("failureBlock({ index")).toBeGreaterThan(source.indexOf("} catch (e) {"));
  });
});
