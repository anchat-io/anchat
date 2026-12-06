/**
 * Where a sign-out may send the login screen. `/login` opens on the welcome
 * step; `/login?open=accounts` opens on the account picker — what "Use another
 * account" on the admission cover lands on: the waiting account is a
 * row there, the phone's other accounts beside it, Create / Import one step back.
 */

export const ACCOUNT_PICKER_PARAM = "accounts";

export const LOGIN_ACCOUNT_PICKER_HREF = `/login?open=${ACCOUNT_PICKER_PARAM}` as const;
