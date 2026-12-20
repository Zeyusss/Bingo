/**
 * @jest-environment jsdom
 */
// The sign-in, in the two steps it now has, from the screen's side.
//
// Row 303's rule still holds and is the reason this case exists: the two "a logout is in
// progress" latches are module-level booleans, and a session that replaces a sign-out on "/"
// must clear them or every later 401 refuses to refresh. What moved is where they are
// cleared - at the end, when a session actually starts, not after the password step, which
// no longer starts one.
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const setLoggingOut = jest.fn();
jest.mock("../../apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
  setLoggingOut: (...args: any[]) => setLoggingOut(...args),
}));

const setAdminLoggingOut = jest.fn();
const refetch = jest.fn();
jest.mock("../../apps/admin-ui/src/hooks/useAdmin", () => ({
  __esModule: true,
  default: () => ({ admin: null, isLoading: false, refetch }),
  setAdminLoggingOut: (...args: any[]) => setAdminLoggingOut(...args),
}));

const replace = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
jest.mock("packages/ui", () => ({ Modal: () => null }));
jest.mock("packages/ui/components/inputs", () => ({
  __esModule: true,
  default: (props: any) => <input {...props} />,
}));

const post = jest.fn();
jest.mock("axios", () => ({
  __esModule: true,
  default: { post: (...args: any[]) => post(...args) },
}));

import AdminLoginPage from "../../apps/admin-ui/src/app/page";

const renderPage = () => {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <AdminLoginPage />
    </QueryClientProvider>,
  );
};

const fillPassword = (email = "admin@bingo.test", password = "correct horse battery") => {
  fireEvent.change(screen.getByPlaceholderText("Support@bingo.com"), { target: { value: email } });
  fireEvent.change(screen.getByPlaceholderText("***********"), { target: { value: password } });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);
};

beforeEach(() => {
  jest.clearAllMocks();
});

it("does not clear the logout latches until the code is accepted", async () => {
  post.mockImplementation(async (url: string) => {
    if (url.endsWith("/api/login-admin")) return { data: { mfaRequired: true } };
    if (url.endsWith("/api/admin-mfa/verify")) return { data: { user: { id: "admin-1" } } };
    throw new Error(`unexpected request ${url}`);
  });

  renderPage();
  fillPassword();

  // The password step answered; the screen is the code step and no session exists yet.
  const codeInput = await screen.findByPlaceholderText("123456");
  expect(setLoggingOut).not.toHaveBeenCalled();
  expect(setAdminLoggingOut).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();

  fireEvent.change(codeInput, { target: { value: "123456" } });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);

  await waitFor(() => expect(setLoggingOut).toHaveBeenCalledWith(false));
  expect(setAdminLoggingOut).toHaveBeenCalledWith(false);
  expect(refetch).toHaveBeenCalled();
  expect(replace).toHaveBeenCalledWith("/dashboard");
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining("/api/admin-mfa/verify"),
    { code: "123456" },
    expect.objectContaining({ withCredentials: true }),
  );
});

it("shows the failure the server sent for a wrong code, and stays on the code step", async () => {
  post.mockImplementation(async (url: string) => {
    if (url.endsWith("/api/login-admin")) return { data: { mfaRequired: true } };
    if (url.endsWith("/api/admin-mfa/verify")) {
      throw {
        response: {
          status: 400,
          data: { message: "That code did not match. Check your authenticator app and try again.", code: "MFA_CODE_WRONG" },
        },
      };
    }
    throw new Error(`unexpected request ${url}`);
  });

  renderPage();
  fillPassword();

  const codeInput = await screen.findByPlaceholderText("123456");
  fireEvent.change(codeInput, { target: { value: "000000" } });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);

  await screen.findByText(/That code did not match/);
  expect(replace).not.toHaveBeenCalled();
  expect(screen.getByPlaceholderText("123456")).toBeTruthy();
});

it("offers a recovery code instead, and signs in with it", async () => {
  post.mockImplementation(async (url: string) => {
    if (url.endsWith("/api/login-admin")) return { data: { mfaRequired: true } };
    if (url.endsWith("/api/admin-mfa/recovery")) return { data: { user: { id: "admin-1" }, recoveryCodesLeft: 9 } };
    throw new Error(`unexpected request ${url}`);
  });

  renderPage();
  fillPassword();

  fireEvent.click(await screen.findByText(/Lost your phone/));
  const input = await screen.findByPlaceholderText("XXXXX-XXXXX");
  fireEvent.change(input, { target: { value: "ABCDE-FGHJK" } });
  fireEvent.submit(document.querySelector("form") as HTMLFormElement);

  await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard"));
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining("/api/admin-mfa/recovery"),
    { code: "ABCDE-FGHJK" },
    expect.objectContaining({ withCredentials: true }),
  );
});
