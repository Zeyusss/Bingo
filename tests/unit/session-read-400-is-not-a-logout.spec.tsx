/** @jest-environment jsdom */
// A session read that fails is not an answer about who is signed in, and only 401 is.
//
// The hook used to return `null` from every branch of its catch - 401 and 400 alike, and a network
// failure with them - so a malformed session request and a signed-out buyer were the same state.
// The effect below it then read that `null` as "signed out" and told the store so: one wrong request
// signed a buyer out of the whole UI, and every surface keyed on the user disappeared with it. These
// two cases are the difference: a 400 leaves a signed-in buyer signed in, and a 401 is still a
// sign-out.
import { render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = jest.fn();
jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args) },
}));

import useUser from "../../apps/user-ui/src/hooks/useUser";
import { useAuthStore } from "../../apps/user-ui/src/store/authStore";

const Probe = () => {
  const { user, isLoading, isError } = useUser();
  return <div data-testid="probe">{JSON.stringify({ user: user ?? null, isLoading, isError })}</div>;
};

const renderProbe = () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>
  );
};

const probe = (view: ReturnType<typeof render>) => JSON.parse(view.getByTestId("probe").textContent || "{}");

beforeEach(() => {
  get.mockReset();
  // The store starts signed in, because that is the state a malformed read used to destroy: a
  // case that starts signed out cannot tell "left alone" from "cleared".
  useAuthStore.setState({ isLoggedIn: true });
});

describe("a session read that fails", () => {
  it("does not sign a buyer out when the request is malformed", async () => {
    get.mockRejectedValue({ response: { status: 400 } });
    const view = renderProbe();

    await waitFor(() => expect(probe(view).isError).toBe(true), { timeout: 8000 });

    expect(useAuthStore.getState().isLoggedIn).toBe(true);
    // Unknown, not absent: nothing answered the question the request asks.
    expect(probe(view).user).toBeNull();
    // And the page is usable rather than stuck on a session that never settles.
    expect(probe(view).isLoading).toBe(false);
  }, 15000);

  it("still signs a buyer out on a 401, because that status is the answer", async () => {
    get.mockRejectedValue({ response: { status: 401 } });
    const view = renderProbe();

    await waitFor(() => expect(probe(view).isLoading).toBe(false), { timeout: 8000 });

    expect(probe(view).isError).toBe(false);
    expect(probe(view).user).toBeNull();
    expect(useAuthStore.getState().isLoggedIn).toBe(false);
  }, 15000);
});
