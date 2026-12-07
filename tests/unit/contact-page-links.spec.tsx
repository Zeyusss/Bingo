import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ContactPage from "../../apps/user-ui/src/app/(routes)/contact/page";

// The page must not advertise accounts or a mailbox that do not exist. The
// footer's own platform links are not this page's content and are a separate
// row, so this asserts on the handle and the address that were invented here.
it("links no invented social handle and no support address", () => {
  const html = renderToStaticMarkup(React.createElement(ContactPage));
  expect(html).not.toContain("bingo-awaken");
  expect(html).not.toContain("support@bingo.com");
});
