import { expect } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

type Reason = string | RegExp;

/** The reason is inside the open dialog or form. Its Cancel, Keep, or Close control removes that dialog or form. */
export async function expectRefusalThenClose(
  dialogOrForm: HTMLElement,
  reason: Reason,
  closeControlName: string | RegExp,
  options?: { staysOnPage?: boolean },
) {
  await waitFor(() => expect(dialogOrForm).toHaveTextContent(reason));
  expect(dialogOrForm).toBeInTheDocument();
  await userEvent.setup().click(within(dialogOrForm).getByRole("button", { name: closeControlName }));
  expect(dialogOrForm).not.toBeInTheDocument();
  if (options?.staysOnPage) expect(document.body).toHaveTextContent(reason);
}

/** The refusal was already cleared. The Cancel or Close control still has to remove the dialog or form. */
export async function expectClosed(dialogOrForm: HTMLElement, closeControlName: string | RegExp) {
  expect(dialogOrForm).toBeInTheDocument();
  await userEvent.setup().click(within(dialogOrForm).getByRole("button", { name: closeControlName }));
  expect(dialogOrForm).not.toBeInTheDocument();
}

/** The outcome already closed the dialog, or the page navigated away from it. */
export async function expectDialogGone(name?: string | RegExp, reason?: Reason) {
  await waitFor(() => {
    expect(screen.queryByRole("dialog", name === undefined ? {} : { name })).not.toBeInTheDocument();
    if (reason !== undefined) expect(document.body).toHaveTextContent(reason);
  });
}

/** A refusal drawn on the page, with no dialog open. */
export async function expectReasonOnPage(reason: Reason) {
  await waitFor(() => {
    expect(document.body).toHaveTextContent(reason);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
}

/**
 * A later dialog must not repeat a refusal that already belongs on the page.
 * Closing it leaves that page reason in place, or leaves it cleared, as the matrix cell says.
 */
export async function expectDialogLeavesPageReason(
  dialog: HTMLElement,
  reason: Reason,
  closeControlName: string | RegExp,
  options: { staysOnPage: boolean },
) {
  expect(dialog).toBeInTheDocument();
  expect(dialog).not.toHaveTextContent(reason);
  await userEvent.setup().click(within(dialog).getByRole("button", { name: closeControlName }));
  expect(dialog).not.toBeInTheDocument();
  if (options.staysOnPage) expect(document.body).toHaveTextContent(reason);
  else expect(document.body).not.toHaveTextContent(reason);
}
