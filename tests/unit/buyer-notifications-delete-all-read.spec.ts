// "Delete All Read" on the buyer's own notifications deletes every read row on the account, with no
// undo, and it used to fire on the first click with nothing asked.
//
// The sentence and the disabled state are one function here (`readRowsAsk`), so the screen cannot
// offer a question with no act behind it, or an act with no question in front of it. The number is
// the server's `meta.readCount`, counted with the delete's own predicate, because the page can be
// showing a filter that holds none of the rows the click removes.
//
// The module cases pin the words; the source assertions pin that the page uses them for both the
// sentence and the guard, which is the half a module test cannot see. The rendered screen is proved
// by a drive against a stub, not here.
import { readFileSync } from "fs";
import { join } from "path";
import { readRowsAsk } from "../../apps/user-ui/src/utils/notification-delete-ask";

const root = join(__dirname, "../..");
const PAGE = "apps/user-ui/src/app/(routes)/profile/page.tsx";

describe("the question the buyer's Delete All Read asks", () => {
  it("states the count, whose rows, and that it cannot be undone", () => {
    const asked = String(readRowsAsk(3));
    expect(asked).toContain("3 read notifications");
    expect(asked).toContain("from your account");
    expect(asked).toContain("cannot be undone");
  });

  it("counts one in the singular", () => {
    expect(String(readRowsAsk(1))).toContain("1 read notification");
    expect(String(readRowsAsk(1))).not.toContain("1 read notifications");
  });

  it("asks nothing when there is nothing to take", () => {
    for (const count of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(readRowsAsk(count)).toBeNull();
    }
    expect(readRowsAsk(2)).not.toBeNull();
  });

  it("names no other audience: the route is scoped to the buyer's own rows", () => {
    const asked = String(readRowsAsk(5));
    expect(asked).not.toContain("admin");
    expect(asked).not.toContain("for every");
  });
});

describe("the buyer's page", () => {
  const source = readFileSync(join(root, PAGE), "utf8");

  it("asks through the module, and its guard is the same function", () => {
    expect(source).toMatch(/import \{ readRowsAsk \} from "apps\/user-ui\/src\/utils\/notification-delete-ask"/);
    expect(source).toMatch(/const ask = readRowsAsk\(readCount\)/);
    // One spelling of the guard: the page derives it from the same value the sentence came from,
    // rather than keeping a second predicate that can stop agreeing with this one.
    expect(source).toMatch(/const canDeleteAllRead = ask !== null;/);
    expect(source).not.toMatch(/canDeleteAllRead\(readCount\)/);
    expect(source).toMatch(/if \(!ask\) return;/);
    expect(source).toMatch(/if \(!window\.confirm\(ask\)\) return;/);
    expect(source).toMatch(/disabled=\{deleteAllReadMutation\.isPending \|\| !canDeleteAllRead\}/);
    expect(source).toMatch(/onClick=\{deleteAllRead\}/);
    expect(source).not.toMatch(/onClick=\{\(\) => deleteAllReadMutation\.mutate\(\)\}/);
  });

  it("takes the count from the server's meta, and no longer from the filtered page", () => {
    expect(source).toMatch(/readCount: 0/);
    expect(source).toMatch(/const readCount = meta\.readCount \?\? 0/);
    expect(source).not.toMatch(/totalNotifications - meta\.unreadCount/);
  });
});
