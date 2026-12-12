// One e2e check, run and recorded: pass, fail, or pinned.
//
// A module of its own because the pinned state is only honest if a pinned check that throws is an
// ordinary failure - that is the path that turns a guarded cap into a red run that must be
// rewritten - and a spec cannot drive that path through the whole runner. Here it is the real
// function the runner calls, with its log line injectable so a test can read what a reader would
// have seen.
//
// `pinned` names what the check is pinned to, as written in the call. It is not a reference: the
// register of rows lives outside this repository, so nothing here can resolve it. The manifest
// entry carries the same text, and the reviewer is what holds the two to the register.
const runCheck = async (results, name, fn, options = {}, log = console.log) => {
  try {
    await fn();
    const entry = { name, ok: true, pinned: options.pinned };
    results.push(entry);
    log(options.pinned ? `PINNED ${name} (not coverage: ${options.pinned})` : `PASS ${name}`);
    return entry;
  } catch (e) {
    const entry = { name, ok: false, why: String((e && e.message) || e) };
    results.push(entry);
    log(`FAIL ${name}: ${entry.why}`);
    return entry;
  }
};

module.exports = { runCheck };
