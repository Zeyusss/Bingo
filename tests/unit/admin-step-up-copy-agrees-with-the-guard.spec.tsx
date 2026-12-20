/**
 * @jest-environment jsdom
 */
// The two sentences a step-up refusal produces, read against the whole list of guarded routes.
//
// A guarded action can say no in two places: the server's refusal (`stepUpRefusal`), which every
// screen surfaces through its own error path, and the dialog the admin app opens to ask for the
// code. They have to agree, and both have to be true over the routes the guard actually covers -
// which is no longer a money list: it includes a delivery-status change, a dispute resolution, an
// order cancellation, a destination verification and the two routes that mint an admin.
//
// The sentences have been wrong three times by enumerating a subset: "before you move money" was
// false on a case reopen and again on eleven routes added later, and "a refund or a case" was
// false on the withdrawal decision. So these cases assert the properties that survive the list
// growing, not the wording: each names the three kinds of thing a guarded action changes, neither
// narrows itself back to money, and both say what the code buys.
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

jest.mock("packages/ui", () => ({
  __esModule: true,
  Modal: ({ isOpen, children }: any) => (isOpen ? <div>{children}</div> : null),
}));
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { post: jest.fn(async () => ({ data: { message: "Confirmed." } })) },
}));

import {
  AdminStepUpProvider,
  STEP_UP_PROMPT_SENTENCE,
  STEP_UP_CODE_REFUSED_FALLBACK,
  useAdminStepUp,
} from "../../apps/admin-ui/src/utils/adminStepUp";
import { stepUpRefusal } from "../../packages/libs/auth/admin-mfa";

// No marker recorded, so the guard refuses and hands back its sentence.
const SERVER_SENTENCE = stepUpRefusal({}) as string;

const Opener = () => {
  const stepUp = useAdminStepUp();
  return (
    <button type="button" onClick={() => stepUp.ensure()}>
      reopen the case
    </button>
  );
};

afterEach(cleanup);

it("both sentences name the three kinds of thing a guarded action changes", () => {
  for (const sentence of [SERVER_SENTENCE, STEP_UP_PROMPT_SENTENCE]) {
    expect(sentence).toMatch(/money/i);
    expect(sentence).toMatch(/order/i);
    expect(sentence).toMatch(/admin account/i);
  }
});

it("neither sentence narrows itself back to money moving", () => {
  // A reopen moves none, a delivery-status change moves none, and minting an admin moves none.
  for (const sentence of [SERVER_SENTENCE, STEP_UP_PROMPT_SENTENCE]) {
    expect(sentence).not.toMatch(/move money/i);
  }
});

it("both say what the code buys", () => {
  expect(SERVER_SENTENCE).toMatch(/fifteen minutes/i);
  expect(STEP_UP_PROMPT_SENTENCE).toMatch(/fifteen minutes/i);
});

it("the dialog draws its sentence rather than a copy of it", () => {
  render(
    <AdminStepUpProvider>
      <Opener />
    </AdminStepUpProvider>,
  );
  fireEvent.click(screen.getByText("reopen the case"));
  expect(screen.getByText(STEP_UP_PROMPT_SENTENCE)).toBeTruthy();
});

it("the refusal does not send a person without the app to check the app", () => {
  expect(STEP_UP_CODE_REFUSED_FALLBACK).not.toMatch(/check the app/i);
  expect(STEP_UP_CODE_REFUSED_FALLBACK).toMatch(/try again/i);
});
