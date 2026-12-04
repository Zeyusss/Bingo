// The checkout address picker accepted an onSelectAddress prop and never called
// it, so clicking an address card did nothing.
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: [
      { id: "a1", label: "Home", name: "A", street: "1 St", city: "C", state: "S", zip: "1", country: "Egypt", isDefault: false },
      { id: "a2", label: "Work", name: "B", street: "2 St", city: "C", state: "S", zip: "2", country: "Egypt", isDefault: false },
    ],
    isLoading: false,
  }),
  useMutation: () => ({ mutate: jest.fn() }),
  useQueryClient: () => ({ getQueryData: () => ({ id: "u1" }), invalidateQueries: jest.fn() }),
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({ __esModule: true, default: {} }));

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ShippingAddressSection from "../../apps/user-ui/src/shared/components/shippingAddress";

const render = (props: any) =>
  renderToStaticMarkup(React.createElement(ShippingAddressSection, props));

it("makes each address card pickable when a handler is given", () => {
  const html = render({ onSelectAddress: () => {}, selectedAddressId: "a2" });

  expect((html.match(/role="button"/g) || []).length).toBe(2);
  expect(html).toContain('aria-pressed="true"');
  expect(html).toContain("cursor-pointer");
});

it("leaves the cards as plain cards when the section is used for management only", () => {
  const html = render({});

  expect(html).not.toContain('role="button"');
  expect(html).not.toContain("cursor-pointer");
});
