/** Pieces of the confirm cards (`ConfirmSpec` in prifly-api.ts), kept apart so that file stays short. */

/** One extra way out of a confirm card (`ConfirmSpec.alternatives`). */
export type ConfirmAlternative = { id: string; label: string; detail?: string };

/** What a confirm call resolves with when the reader clicked an alternative instead. */
export type ConfirmPicked = { alternative: string };

/**
 * One field of a confirm card's form (`ConfirmSpec.form`): a line of `text`
 * (the default), a `textarea` drawn the card's full width, a `choice` among
 * `options`, or a `date` (YYYY-MM-DD). A `required` one left empty keeps
 * Confirm off and says so.
 */
export type ConfirmFormField = {
  key: string;
  label: string;
  kind?: "text" | "textarea" | "choice" | "date";
  value: string;
  options?: { value: string; label: string }[];
  required?: boolean;
  /** A line under the field. */
  hint?: string;
};

/** A mail drawn as the recipient will see it. */
export type ConfirmMail = {
  from?: string;
  to: string;
  subject: string;
  draft?: boolean;
  /** The plain text: drawn when there is no `html`. */
  text: string;
  /** `cid:` references resolve to `images` by `id`; nothing else is loaded. */
  html?: string;
  images?: { id: string; mimeType: string; bytes: Uint8Array }[];
};
